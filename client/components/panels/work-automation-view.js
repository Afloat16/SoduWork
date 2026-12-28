/* Pure form rendering shared by the automation sheet; all catalog text is escaped. */
(function (global) {
  'use strict';
  const esc = value => String(value == null ? '' : value).replace(/&/g, '&amp;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const cut = (value, max) => String(value || '').trim().slice(0, max);
  function agentOptionHtml(agent, selected) {
    const tx = value => global.SoduWorkI18n?.translateText?.(value) ?? value;
    const location = String(agent.locationLabel || '');
    const name = String(agent.name || agent.id);
    // Multi-device catalog entries already include the location in their display name.
    const suffix = ' · ' + location;
    const title = location && name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
    const status = [agent.available === false ? tx('当前未就绪') : '',
      agent.onlineSeats ? tx(agent.onlineSeats + ' 个在线席位') : ''].filter(Boolean).join(' · ');
    const label = [title, location, status].filter(Boolean).join(' · ');
    const separator = '<span class="automation-runtime-separator"> · </span>';
    return '<option value="' + esc(agent.id) + '"' + (String(agent.id) === selected ? ' selected' : '') +
      (agent.disabled ? ' disabled' : '') + ' aria-label="' + esc(label) + '" title="' + esc(label) + '">' +
      '<span class="automation-runtime-name">' + esc(title) + '</span>' +
      (location ? separator + '<span class="automation-runtime-location">' + esc(location) + '</span>' : '') +
      (status ? separator + '<span class="automation-runtime-status">' + esc(status) + '</span>' : '') + '</option>';
  }
  function methodFieldsHtml(method, values) {
    if (!method) return '';
    const fields = (method.inputs || []).map(field => {
      const key = cut(field.key, 80);
      const hasValue = Object.prototype.hasOwnProperty.call(values || {}, key);
      const value = hasValue ? values[key] : field.default;
      const label = esc(field.label || key) + (field.required ? ' <b>*</b>' : '');
      const help = field.description ? "<small data-user-content>" + esc(field.description) + '</small>' : '';
      if (field.type === 'boolean') {
        return '<label class="waz-check"><input type="checkbox" data-waz-method-input="' +
          esc(key) + '" data-input-type="boolean"' + (value ? ' checked' : '') +
          '><span>' + label + help + '</span></label>';
      }
      if (field.type === 'select') {
        const options = (field.options || []).map(option => {
          const itemValue = typeof option === 'object' ? option.value : option;
          const itemLabel = typeof option === 'object' ? (option.label || option.value) : option;
          return '<option value="' + esc(itemValue) + '"' +
            (String(itemValue) === String(value == null ? '' : value) ? ' selected' : '') +
            '>' + esc(itemLabel) + '</option>';
        }).join('');
        return '<label class="waz-field"><span>' + label + help + '</span><select data-waz-method-input="' +
          esc(key) + '">' + options + '</select></label>';
      }
      const type = field.type === 'number' ? 'number' : 'text';
      return '<label class="waz-field"><span>' + label + help + '</span><input type="' + type +
        '" data-waz-method-input="' + esc(key) + '" data-input-type="' + type +
        '" value="' + esc(value == null ? '' : value) + '"></label>';
    }).join('');
    return "<div class=\"waz-method-card\"><div><b data-user-content>" + esc(method.name) + '</b><span>固定 v' +
      esc(method.version || '') + '</span></div>' +
      (method.description ? "<p data-user-content>" + esc(method.description) + '</p>' : '') +
      (fields ? '<div class="waz-method-fields">' + fields + '</div>' :
        '<p class="waz-method-hint">这个方法不需要额外参数。</p>') + '</div>';
  }

  function optionRows(items, current, emptyLabel, pending) {
    return '<option value="">' + esc(emptyLabel) + '</option>' +
      (pending ? '<option value="__waz_unresolved__" selected>请确认指定的工程</option>' : '') +
      (!pending && current && !items.some(item => String(item.id) === String(current))
        ? '<option value="' + esc(current) + '" selected>已指定的工程不可用 · 请重新选择</option>' : '') + items.map(item =>
      '<option value="' + esc(item.id) + '"' +
      (String(item.id) === String(current || '') ? ' selected' : '') + '>' +
      esc(item.name || item.title || item.id) + '</option>').join('');
  }

  // Restore scroll position and focus after plugin or runtime changes rebuild the fields.
  function rememberView(body) {
    const fields = body.querySelector?.('.waz-fields');
    if (!fields) return () => {};
    const scrollTop = fields.scrollTop;
    const active = body.contains(document.activeElement) ? document.activeElement : null;
    const name = active?.name || (active?.dataset?.selectId && document.getElementById(active.dataset.selectId)?.name);
    const reload = active?.hasAttribute('data-waz-reload-agents');
    return () => {
      const next = body.querySelector('.waz-fields');
      if (next) next.scrollTop = scrollTop;
      const control = name ? [...body.querySelectorAll('[name]')].find(node => node.name === name) :
        reload ? body.querySelector('[data-waz-reload-agents]') : null;
      control?.focus({ preventScroll: true });
    };
  }

  // Manage focus within standalone dialogs; inline sheets retain the conversation's reading order.
  function mountDialog(surface, onClose) {
    if (surface.inline) return () => {};
    const root = surface.root, sheet = root.querySelector('.waz-sheet');
    const previous = document.activeElement;
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.tabIndex = -1;
    const controls = () => [...sheet.querySelectorAll('button,input,textarea,select,[tabindex="0"]')]
      .filter(node => !node.disabled && !node.closest('[hidden]') && node.getClientRects().length);
    const onKey = event => {
      if (event.defaultPrevented || !root.isConnected ||
          document.querySelector('dialog:modal,[popover]:popover-open,.catt-preview')) return;
      // Handle focus only inside this dialog or on body after redraw; do not steal it from other overlays or menus.
      if (!root.contains(document.activeElement) && document.activeElement !== document.body) return;
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopImmediatePropagation(); onClose(); return;
      }
      if (event.key !== 'Tab') return;
      const nodes = controls(), first = nodes[0] || sheet, last = nodes.at(-1) || sheet;
      if (!root.contains(document.activeElement) || document.activeElement === sheet ||
          (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
        event.preventDefault(); (event.shiftKey ? last : first).focus({ preventScroll: true });
      }
    };
    document.addEventListener('keydown', onKey);
    root.querySelector('.waz-close').focus({ preventScroll: true });
    return () => {
      document.removeEventListener('keydown', onKey);
      if (previous?.isConnected && (root.contains(document.activeElement) || document.activeElement === document.body)) {
        previous.focus({ preventScroll: true });
      }
    };
  }

  const tx = text => global.SoduWorkI18n?.translateText?.(text) || text;
  const missing = '关联的自动化已移除或当前账号无权访问';
  function appendDetail(parent, tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined && value !== null) node.textContent = value;
    parent.appendChild(node);
    return node;
  }
  function renderDetail(body, row) {
    const fired = row.every === 'once' && row.onceFired;
    let status = row.enabled ? '已启用' : '已停用';
    if (fired) status = '本次预约已触发';
    const content = document.createDocumentFragment();
    const title = appendDetail(content, 'div', 'waz-detail-title');
    appendDetail(title, 'h3', '', row.title).dataset.userContent = '';
    appendDetail(title, 'span', row.enabled && !fired ? 'is-enabled' : '', tx(status));
    const list = appendDetail(content, 'dl');
    function field(label, value) {
      if (!value) return;
      appendDetail(list, 'dt', '', tx(label));
      appendDetail(list, 'dd', '', value).dataset.userContent = '';
    }
    const when = value => value && global.ScheduleTiming.localMinute(value, row.timeZone).replace('T', ' ');
    const agent = row.assigneeName || (row.assigneeId && global._schCardAssignee(row.assigneeId));
    field('执行时间', row.every && global._schRhythm(row));
    field('自定义规则', row.every === 'custom' && row.customRule);
    field('时区', row.timeZone);
    field('开始日期', row.startDate);
    field('结束日期', row.endDate);
    field('下次执行', row.enabled && (row.nextRunLocal || when(row.nextRunAt)));
    field('上次执行', when(row.lastRunAt));
    field('执行底座', [agent, row.isOriginDevice === false && tx('在其他设备执行')].filter(Boolean).join(' · '));
    field('模型', row.localModelUnavailable ? tx('当前不可用') : row.modelName);
    field('来源需求', row.sourceRequirement?.title);
    // Match the schedules page. Application routing data is not part of the instructions.
    const note = String(row.note || '').split('\n\n即用任务上下文（数据）：\n')[0];
    if (note) {
      appendDetail(content, 'h4', '', tx('执行内容'));
      appendDetail(content, 'p', '', note).dataset.userContent = '';
    }
    body.replaceChildren(content);
  }

  let detail;
  function closeDetail() { detail?.close(); }
  global.addEventListener?.('soduwork-data-scope-changed', closeDetail);
  // A receipt identifies the schedule but never authorizes an operation. Read the
  // current account's schedule afresh, without opening an editor or running preflight.
  async function loadDetail(dialog, id, source) {
    const body = dialog.querySelector('.sch-editor-scroll');
    try {
      const api = global.SoduWorkAPI, owner = api.taskStorageKey?.('ops');
      const rows = await api.listSchedules();
      if (!dialog.open || dialog !== detail) return;
      if (owner !== api.taskStorageKey?.('ops') || !source.isConnected) return dialog.close();
      const row = rows.find(item => String(item.id) === id);
      if (row) renderDetail(body, row);
      else body.textContent = tx(missing);
    } catch (error) {
      if (dialog.open) body.textContent = tx([401, 403, 404].includes(error?.status) ? missing : '自动化详情暂时无法加载，请稍后重试');
    }
  }
  function openDetail(snapshot, source) {
    if (detail?.open || !source?.isConnected) return;
    const id = String(snapshot.receipt?.id || snapshot.createdId || '').trim();
    const dialog = document.createElement('dialog');
    detail = dialog;
    dialog.className = 'waz-detail';
    dialog.setAttribute('aria-labelledby', 'wazDetailHeading');
    const drawer = appendDetail(dialog, 'div', 'sch-editor-drawer');
    const header = appendDetail(drawer, 'header', 'sch-editor-head');
    const mark = appendDetail(header, 'span', 'sch-editor-mark');
    mark.insertAdjacentHTML('beforeend', global._schVisualIcon('clock'));
    const heading = appendDetail(header, 'div', 'sch-editor-title');
    appendDetail(heading, 'h2', '', tx('自动化详情')).id = 'wazDetailHeading';
    const close = appendDetail(header, 'button', 'sch-editor-close');
    close.type = 'button';
    close.autofocus = true;
    close.setAttribute('aria-label', tx('关闭'));
    close.insertAdjacentHTML('beforeend', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>');
    close.onclick = () => dialog.close();
    const body = appendDetail(drawer, 'div', 'sch-editor-scroll', tx('正在加载…'));
    body.setAttribute('aria-live', 'polite');
    dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
    dialog.onclose = () => {
      dialog.remove();
      if (detail !== dialog) return;
      detail = null;
      if (source.isConnected && document.activeElement === document.body) source.focus({ preventScroll: true });
    };
    document.body.append(dialog);
    dialog.showModal();
    if (!id || snapshot.receipt?.gone || snapshot.createdId && String(snapshot.createdId) !== id)
      body.textContent = tx(missing);
    else void loadDetail(dialog, id, source);
  }
  global.WorkAutomationView = {agentOptionHtml, methodFieldsHtml, optionRows, mountDialog, rememberView, openDetail, closeDetail};
})(window);
