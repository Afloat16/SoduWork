(function (global) {
  'use strict';
  let current = null;
  const api = () => global.soduWorkAPI?.deviceDirect;
  function element(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attrs || {})) node.setAttribute(name, value);
    node.append(...children);
    return node;
  }
  const button = (marker, label, primary = false) => element('button', {
    type: 'button', class: primary ? 'sw-btn sw-btn-primary' : 'sw-btn', [marker]: '',
  }, label);
  const field = (label, tag, attrs) => element('label', {}, label, element(tag, attrs));
  const scope = () => global.SoduWorkAPI?.taskStorageKey?.('device-direct-transfers') || '';
  const size = value => Number(value) >= 1048576 ? (Number(value) / 1048576).toFixed(1) + ' MB' : Math.ceil(Number(value || 0) / 1024) + ' KB';
  const phases = { preview: '待确认', offered: '等待接收设备确认', accepted: '接收设备已同意', transferring: '正在传输',
    prepared: '内容已校验，等待转移执行权', ready: '内容已校验，等待转移执行权', granting: '正在转移执行权', granted: '执行权已转移', committed: '迁移完成', completed: '迁移完成', done: '迁移完成', active: '已接收执行权', sending: '正在传输', packing: '正在打包',
    aborted: '迁移已取消', cancelled: '迁移已取消', failed: '迁移未完成', uncertain: '状态待核对' };
  function saved(key) {
    try { return JSON.parse(global.localStorage.getItem(key) || '[]').filter(row => row && typeof row.operationId === 'string').slice(-20); }
    catch (_) { return []; }
  }
  function remember(key, value) {
    if (!key || !value?.operationId) return;
    const rows = saved(key).filter(row => row.operationId !== value.operationId);
    rows.push({ operationId: value.operationId, sessionId: value.sessionId, targetDeviceId: value.targetDeviceId });
    try { global.localStorage.setItem(key, JSON.stringify(rows.slice(-20))); } catch (_) { /* The native transfer journal remains authoritative. */ }
  }
  function open(options = {}) {
    if (!api()) { global.petSay?.('请更新客户端后使用设备直连'); return; }
    current?.close();
    const owner = scope(), source = options.source || null;
    const dialog = document.createElement('dialog');
    dialog.className = 'device-direct-dialog';
    dialog.setAttribute('aria-labelledby', 'deviceDirectTitle');
    const views = [
      ['receive', '接收连接'], ['connect', '连接电脑'], ['peers', '已配对设备'], ['transfer', '会话迁移'],
    ];
    const panel = (key, ...children) => element('div', {
      'data-direct-panel': key, id: 'direct-' + key, hidden: '', role: 'region', 'aria-labelledby': 'direct-nav-' + key,
    }, ...children);
    const closeButton = element('button', { class: 'sw-btn', type: 'button', 'data-close': '', 'aria-label': '关闭' }, '×');
    dialog.append(element('header', {},
      element('div', {}, element('h2', { id: 'deviceDirectTitle' }, '设备直连与迁移'),
        element('p', {}, '在登录同一账号的两台电脑之间，只读查看或迁移会话。')), closeButton),
    element('nav', { 'aria-label': '设备直连与迁移' }, ...views.map(([key, title]) =>
      element('button', { type: 'button', class: 'sw-btn', 'data-direct-view': key,
        id: 'direct-nav-' + key, 'aria-controls': 'direct-' + key }, title))),
    element('div', { class: 'device-direct-body' },
      panel('receive',
        element('section', {},
          element('div', { class: 'device-direct-heading' },
            element('h3', {}, '本机直连'), element('span', { 'data-listener': '' }, '正在读取…')),
          element('p', { 'data-listen-hint': '' }),
          element('div', { class: 'device-direct-fields', 'data-listen-form': '', hidden: '' },
            field('监听地址', 'input', { 'data-host': '', value: '0.0.0.0', maxlength: 80, autocomplete: 'off' }),
            field('端口', 'input', { 'data-port': '', type: 'number', min: 0, max: 65535, value: 0, required: '' }),
            button('data-listen', '开启直连', true)),
          element('div', { class: 'device-direct-heading', 'data-active-listener': '', hidden: '' },
            element('p', { 'data-endpoints': '' }), button('data-stop', '关闭直连'))),
        element('section', {},
          element('h3', {}, '一次性配对信息'),
          element('p', {}, '只读配对仅允许查看会话。迁移配对允许转移选定的会话和文件。'),
          element('div', { class: 'device-direct-actions' },
            button('data-read-offer', '生成只读配对信息'), button('data-offer', '生成迁移配对信息')),
          element('label', { 'data-offer-box': '', hidden: '' }, '配对信息（仅在另一台本人设备输入）',
            element('textarea', { 'data-offer-value': '', readonly: '', rows: 3, autocomplete: 'off', spellcheck: 'false' })))),
      panel('connect', element('section', {},
        element('h3', {}, '连接另一台电脑'),
        element('p', {}, '首次连接需要双方确认设备身份。不会经 Hub 转发会话，也不会自动改连其他设备。'),
        element('form', { 'data-connect-form': '' },
          field('对端直连地址', 'input', { 'data-endpoint': '', placeholder: '输入对端显示的地址', maxlength: 512, autocomplete: 'off', required: '' }),
          field('对端设备标识', 'input', { 'data-expected-device': '', maxlength: 180, autocomplete: 'off', placeholder: '粘贴完整配对信息时可留空' }),
          field('对端一次性配对信息', 'textarea', { 'data-pair-input': '', rows: 3, maxlength: 16000, autocomplete: 'off', spellcheck: 'false', required: '' }),
          element('button', { class: 'sw-btn sw-btn-primary', type: 'submit' }, '配对并连接')))),
      panel('peers',
        element('section', {},
          element('div', { class: 'device-direct-heading' }, element('h3', {}, '设备列表'), button('data-refresh', '刷新连接状态')),
          element('div', { 'data-peers': '' })),
        element('section', { 'data-history-section': '', hidden: '' }, element('h3', { 'data-history-title': '' }, '只读会话'),
          element('div', { 'data-history-body': '' }), button('data-history-more', '加载更多'))),
      panel('transfer',
        element('section', { 'data-migration-section': '' }, element('h3', {}, '迁移当前本机会话'), element('p', { 'data-source': '' }),
          element('div', { 'data-migration-actions': '' },
            element('label', {}, '接收电脑', element('select', { 'data-target': '' }, element('option', { value: '' }, '请选择已配对的电脑'))),
            button('data-preview', '检查迁移内容', true)), element('div', { 'data-preview-result': '' })),
        element('section', {}, element('h3', {}, '迁移恢复'), element('p', {}, '中断后先核对同一迁移记录，再恢复。不会自动再次提交会话。'),
          element('div', { 'data-recovery': '' })))),
    element('p', { class: 'device-direct-status', 'data-status': '', role: 'status', 'aria-live': 'polite' }));
    let closed = false, busy = false, revision = 0, preview = null;
    const node = selector => dialog.querySelector(selector);
    const alive = () => !closed && scope() === owner && dialog.isConnected;
    const sourceAlive = () => source && global.NativeChat?.sessionInfo?.().ref === source.ref &&
      global.NativeChat?.sessionInfo?.().sessionId === source.sessionId;
    let listening = false;
    function showView(key) {
      dialog.querySelectorAll('[data-direct-view]').forEach(tab => {
        tab.setAttribute('aria-pressed', String(tab.dataset.directView === key));
      });
      dialog.querySelectorAll('[data-direct-panel]').forEach(page => { page.hidden = page.dataset.directPanel !== key; });
      node('.device-direct-body').scrollTop = 0;
      node('[data-status]').textContent = '';
    }
    dialog.querySelectorAll('[data-direct-view]').forEach(tab => {
      tab.onclick = () => showView(tab.dataset.directView);
    });
    showView(options.history ? 'peers' : source ? 'transfer' : 'receive');
    node('[data-migration-actions]').hidden = !source || Boolean(source.cloudHandoff);
    function close() {
      if (closed) return;
      closed = true; revision++;
      node('[data-offer-value]').value = ''; node('[data-pair-input]').value = '';
      global.removeEventListener('soduwork-data-scope-changed', changed);
      dialog.close(); dialog.remove(); if (current?.dialog === dialog) current = null;
    }
    const changed = () => { if (scope() !== owner) close(); };
    global.addEventListener('soduwork-data-scope-changed', changed);
    function status(value) { if (alive()) node('[data-status]').textContent = value || ''; }
    async function run(job) {
      if (busy || !alive()) return;
      busy = true; const stamp = ++revision;
      dialog.setAttribute('aria-busy', 'true');
      dialog.querySelectorAll('button:not([data-close])').forEach(button => { button.disabled = true; });
      status('正在处理…');
      try { await job(() => alive() && stamp === revision); }
      catch (error) {
        if (alive() && stamp === revision) {
          if (node('[data-listen-form]').hidden && node('[data-active-listener]').hidden) {
            node('[data-listener]').textContent = '状态不可用';
            node('[data-listen-hint]').textContent = '请在“已配对设备”中刷新连接状态。';
          }
          status(String(error?.message || '操作未完成，请核对连接后重试'));
        }
      }
      finally {
        busy = false;
        if (alive()) {
          dialog.removeAttribute('aria-busy');
          dialog.querySelectorAll('button:not([data-close])').forEach(button => { button.disabled = false; });
          node('[data-offer]').disabled = node('[data-read-offer]').disabled = !listening;
          node('[data-preview]').disabled = !sourceAlive() || source?.cloudHandoff || !node('[data-target]').value;
        }
      }
    }
    const migrationInput = record => ({ ref: source?.ref || '', sessionId: record.sessionId,
      targetDeviceId: record.targetDeviceId, operationId: record.operationId });
    function recovery() {
      const host = node('[data-recovery]'); host.replaceChildren();
      for (const record of saved(owner).reverse()) {
        const row = document.createElement('div'); row.className = 'device-direct-receipt';
        const title = document.createElement('p'); title.textContent = '迁移 ' + record.operationId;
        const result = document.createElement('p'); result.setAttribute('role', 'status');
        row.append(title, result);
        for (const [action, label] of [['status', '核对状态'], ['resume', '恢复迁移'], ['cancel', '取消未完成迁移']]) {
          const button = document.createElement('button'); button.className = 'sw-btn'; button.type = 'button'; button.textContent = label;
          button.onclick = () => run(async valid => {
            const value = await api().migration[action](migrationInput(record));
            if (!valid()) return;
            result.textContent = phases[value.state] || value.state || value.reason || '状态已更新';
            status(value.reason || '迁移状态已更新');
          }); row.append(button);
        }
        host.append(row);
      }
      if (!host.children.length) host.append(element('p', { class: 'device-direct-empty' }, '此账号在本机暂无迁移记录'));
    }
    let requestedHistory = options.history, displayedPeer = '';
    async function showHistory(peerId, id, after, valid) {
      const section = node('[data-history-section]'), body = node('[data-history-body]'), more = node('[data-history-more]');
      if (!after) { body.replaceChildren(); more.hidden = true; }
      section.hidden = false;
      displayedPeer = peerId;
      const result = await api().history({ peerId, action: id ? 'read' : 'list', ...(id ? { id } : {}), after, limit: 50 });
      if (!valid()) return;
      node('[data-history-title]').textContent = id ? result.conversation?.title || '只读会话' : '来源电脑的会话';
      for (const item of result.items || []) {
        if (id) {
          let message = [...body.children].find(row => row.dataset.messageId === item.id);
          if (!message) {
            message = element('article', {}, element('strong', {}, item.role === 'user' ? '用户' : '助手'), element('p', {}));
            message.dataset.messageId = item.id; body.append(message);
          }
          const text = message.lastElementChild;
          text.textContent = (item.delta ? text.textContent : '') + (item.text || '');
        } else if (!item.deleted) {
          const entry = element('button', { type: 'button', class: 'sw-btn' }, item.title || '本地对话');
          entry.onclick = () => run(check => showHistory(peerId, item.id, 0, check));
          body.append(entry);
        }
      }
      if (!body.childElementCount) body.textContent = id ? '暂无可读消息' : '暂无会话';
      more.hidden = !result.hasMore || !Number.isSafeInteger(result.cursor) || result.cursor <= after;
      more.onclick = () => run(check => showHistory(peerId, id, result.cursor, check));
      status('正在只读查看来源电脑的会话');
      if (!after) section.scrollIntoView({ block: 'start' });
    }
    async function refresh(valid) {
      const [state, result] = await Promise.all([api().status(), api().peers()]);
      if (!valid()) return;
      const endpoints = Array.isArray(state.endpoints) ? state.endpoints.join('、') : state.endpoint || '';
      listening = Boolean(state.listening);
      node('[data-listener]').textContent = listening ? '直连已开启' : '直连未开启';
      node('[data-listener]').classList.toggle('is-on', listening);
      node('[data-listen-form]').hidden = node('[data-listen-hint]').hidden = listening;
      if (!listening) node('[data-listen-hint]').textContent = '请使用两台电脑都能访问的局域网或专用网络地址。端口填 0 时自动分配。';
      node('[data-active-listener]').hidden = !listening;
      node('[data-endpoints]').textContent = endpoints || '暂无可用的直连地址';
      if (!listening) {
        node('[data-offer-box]').hidden = true;
        node('[data-offer-value]').value = '';
      }
      const rows = Array.isArray(result) ? result : result.items || result.peers || [];
      const list = node('[data-peers]'), target = node('[data-target]'), selected = target.value;
      list.replaceChildren(); target.replaceChildren(element('option', { value: '' }, '请选择已配对的电脑'));
      for (const item of rows) {
        const id = item.deviceId || item.peerId, row = document.createElement('div'); row.className = 'device-direct-peer';
        const label = document.createElement('span'); label.textContent = (item.name || id) + ' · ' + (item.role === 'mobile' ? '移动端' : '电脑') + (item.connected ? ' · 已连接' : '');
        const remove = document.createElement('button'); remove.className = 'sw-btn'; remove.type = 'button'; remove.textContent = '断开连接';
        remove.onclick = () => run(async valid => { await api().disconnect({ peerId: item.peerId || id }); if (valid()) { await refresh(valid); status('已断开设备'); } });
        row.append(label);
        if (item.historyReadable) {
          const read = button('data-browse-history', '只读查看会话');
          read.onclick = () => run(check => showHistory(id, '', 0, check)); row.append(read);
        }
        row.append(remove); list.append(row);
        if (item.role === 'desktop' && !item.readOnlyPair) { const option = document.createElement('option'); option.value = id; option.textContent = item.name || id; target.append(option); }
      }
      if (!rows.length) {
        const connect = button('data-go-connect', '连接电脑');
        connect.onclick = () => { showView('connect'); node('[data-endpoint]').focus(); };
        list.append(element('div', { class: 'device-direct-empty' },
          element('strong', {}, '尚未配对设备'), element('p', {}, '在另一台电脑上开启直连并生成配对信息。'), connect));
      }
      if ([...target.options].some(option => option.value === selected)) target.value = selected;
      recovery(); status('连接状态已更新');
      if (displayedPeer && !rows.some(row => row.historyReadable && row.deviceId === displayedPeer)) {
        node('[data-history-section]').hidden = true; node('[data-history-body]').replaceChildren(); displayedPeer = '';
      }
      if (requestedHistory) {
        const target = rows.find(row => row.deviceId === requestedHistory.deviceId && row.historyReadable);
        if (!target) {
          showView('connect');
          node('[data-expected-device]').value = requestedHistory.deviceId;
          status('请在来源电脑生成只读配对信息，并在此处连接该设备。');
        } else {
          showView('peers');
          const selected = requestedHistory; requestedHistory = null;
          await showHistory(target.peerId || target.deviceId, selected.sessionId || '', 0, valid);
        }
      }
    }
    node('[data-close]').onclick = close;
    dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
    node('[data-listen]').onclick = () => run(async valid => {
      if (!node('[data-port]').reportValidity()) { status(''); return; }
      await api().listen({ host: node('[data-host]').value.trim(), port: Number(node('[data-port]').value) });
      if (valid()) await refresh(valid);
    });
    node('[data-stop]').onclick = () => run(async valid => {
      await api().stop();
      if (!valid()) return;
      node('[data-offer-box]').hidden = true;
      node('[data-offer-value]').value = '';
      await refresh(valid);
    });
    const offer = access => run(async valid => {
      const value = await api().offer(access ? {access} : undefined); if (!valid()) return;
      node('[data-offer-box]').hidden = false;
      node('[data-offer-value]').value = JSON.stringify({ offer: value.offer, deviceId: value.deviceId, endpoints: value.endpoints });
      node('[data-offer-value]').focus();
      node('[data-offer-value]').select();
      status('一次性配对信息已生成，请在有效期内使用；不要发送给其他人');
    });
    node('[data-offer]').onclick = () => offer();
    node('[data-read-offer]').onclick = () => offer('history-read');
    node('[data-connect-form]').onsubmit = event => { event.preventDefault(); void run(async valid => {
      let offer = node('[data-pair-input]').value.trim();
      try { offer = JSON.parse(offer); } catch (_) { /* Opaque offers remain strings. */ }
      const expectedDeviceId = node('[data-expected-device]').value.trim() || offer?.deviceId;
      if (!expectedDeviceId) throw Error('请填写对端设备标识，或粘贴完整配对信息');
      await api().connect({ endpoint: node('[data-endpoint]').value.trim(), offer: offer?.offer || offer, expectedDeviceId });
      if (valid()) { node('[data-pair-input]').value = ''; showView('peers'); await refresh(valid); }
    }); };
    node('[data-refresh]').onclick = () => run(refresh);
    node('[data-source]').textContent = source && !source.cloudHandoff
      ? (source.title || '当前本机会话') + '。迁移需要对端逐次同意，成功后执行权转移到对端。'
      : '请在本人持有的本机会话中打开“添加与设置 → 迁移到本人设备”。';
    node('[data-preview]').disabled = true;
    node('[data-target]').onchange = () => { preview = null; node('[data-preview-result]').replaceChildren(); node('[data-preview]').disabled = !sourceAlive() || !node('[data-target]').value; };
    node('[data-preview]').onclick = () => run(async valid => {
      if (!sourceAlive() || source.cloudHandoff) throw Error('请重新打开当前本机会话的迁移入口');
      const value = await api().migration.preview({ ref: source.ref, sessionId: source.sessionId, targetDeviceId: node('[data-target]').value });
      if (!valid() || !sourceAlive()) return;
      preview = value;
      const host = node('[data-preview-result]');
      host.replaceChildren(element('p', {}, '会话记录将迁移。请选择需要一并传输的工作文件；默认不选任何文件。'),
        element('p', {}, '候选文件 ' + (value.files || []).length + ' 个，共 ' + size(value.totalBytes) + '；已排除 ' + Number(value.excludedCount || 0) + ' 项。'),
        button('data-select-all', '明确选择全部文件'), element('div', { class: 'device-direct-files' }), button('data-start', '确认迁移所选内容', true));
      const files = host.querySelector('.device-direct-files');
      if (value.workspaceNotice) {
        const notice = element('p', { 'data-workspace-notice': '', role: 'status' });
        notice.textContent = String(value.workspaceNotice);
        files.before(notice);
      }
      for (const file of value.files || []) {
        const label = document.createElement('label'), checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.value = file.path;
        const paths = file.historyAlias ? file.path + ' / ' + file.historyAlias : file.path;
        label.append(checkbox, document.createTextNode(paths + ' · ' + size(file.size))); files.append(label);
      }
      host.querySelector('[data-select-all]').onclick = () => { files.querySelectorAll('input').forEach(input => { input.checked = true; }); };
      host.querySelector('[data-start]').onclick = () => run(async valid => {
        if (!sourceAlive() || preview !== value) throw Error('会话或迁移预览已变化，请重新检查');
        const selectedPaths = [...files.querySelectorAll('input:checked')].map(input => input.value);
        remember(owner, value); recovery();
        const result = await api().migration.start({ ...migrationInput(value), selectedPaths });
        if (!valid()) return;
        status(result.reason || phases[result.state] || '迁移请求已处理，请核对状态'); recovery();
      });
      status('请检查文件清单后确认迁移');
      host.scrollIntoView({ block: 'nearest' });
    });
    current = { dialog, close }; document.body.append(dialog); dialog.showModal();
    void run(async valid => {
      await refresh(valid);
      if (valid() && !options.history) status('');
    });
  }
  global.document?.addEventListener('click', event => {
    if (!event.target.closest?.('[data-device-direct-transfer]')) return;
    global.WorkComposer?.closeMore?.();
    open({ source: global.NativeChat?.sessionInfo?.() });
  });
  global.DeviceDirect = { open };
})(window);
