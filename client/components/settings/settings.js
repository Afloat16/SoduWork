/* Settings UI shared by the workspace and desktop overlay.
   Only the workspace contains the settings form; overlay bindings safely do nothing without its DOM.
   Scale, font, visibility, and work-root helpers remain available in both windows.
   Store.saveCfg() broadcasts changes through WinSync so each window reapplies its own effects.
   Do not load app/app.js here: its startup and polling side effects must run only once. */

/* ---------- Panel visibility ---------- */
function openSettings() {
  const panel = document.getElementById('settingsPanel');
  if (!panel) return;
  void globalThis.AccessPreferences?.refresh?.();
  _syncSeg('shapeSeg', 'shape', cfg.shape);
  _syncSeg('genderSeg', 'gender', cfg.gender);
  _syncSeg('scaleSeg', 'scale', cfg.uiScale || 'medium');
  _syncSeg('fontSeg', 'font', cfg.fontScale || 'medium');
  _syncLocaleSelect((cfg && cfg.locale) || (globalThis.SoduWorkI18n && SoduWorkI18n.getLocale && SoduWorkI18n.getLocale()) || 'zh-CN');
  _applyLocaleUI();
  /* Refresh the work directory and binding state when opening settings. */
  void _ensureDefaultWorkRoot();
  _refreshBindNote();
  _refreshClientUpdateStatus();
  panel.classList.add('show');
  /*
   * Reset scroll after showing the panel and again on the next frame; asynchronous binding
   * text can otherwise shift the initial view through scroll anchoring.
   */
  const resetScroll = () => {
    panel.scrollTop = 0;
    const body = panel.querySelector?.('.set-body');
    if (body) body.scrollTop = 0;
  };
  resetScroll();
  requestAnimationFrame(resetScroll);
  if (typeof placeDockPopup === 'function') placeDockPopup(panel);
  if (typeof expandForOverlay === 'function') expandForOverlay();
}
function closeSettings() {
  const panel = document.getElementById('settingsPanel');
  // Dispose the body-level menu before this page is hidden; reopening creates one fresh control.
  if (panel) globalThis.ForwardSelect?.destroy?.(panel);
  if (panel) panel.classList.remove('show');
  if (typeof shrinkFromOverlay === 'function') shrinkFromOverlay();
}
function _syncSeg(segId, key, val) {
  const seg = document.getElementById(segId);
  if (!seg) return;
  seg.querySelectorAll('button').forEach(b => {
    const selected = b.getAttribute('data-' + key) === val;
    b.classList.toggle('active', selected);
    b.setAttribute?.('aria-pressed', String(selected));
  });
}
function _applyLocaleUI() {
  if (!globalThis.SoduWorkI18n || typeof SoduWorkI18n.t !== 'function') return;
  document.documentElement.lang = SoduWorkI18n.getLocale();
  SoduWorkI18n.translateNode(document.getElementById('settingsPanel'));
  _syncLocaleSelect(SoduWorkI18n.getLocale());
}
function _syncLocaleSelect(value) {
  const select = document.getElementById('localeSelect');
  if (!select) return;
  select.value = value;
  if (select.dataset) select.dataset.searchPlaceholder = globalThis.SoduWorkI18n?.translateText?.('搜索') || '搜索';
  // Use the existing in-page picker instead of an OS popup with a separate focus lifecycle.
  // Keep the select as the value owner so persistence and cross-window locale changes agree.
  const root = select.closest?.('#settingsPanel');
  if (root) globalThis.ForwardSelect?.enhance?.(root);
}

/* Desktop widgets and text scale independently without resizing windows. */
function applyScale(v) {
  const s = { small: 0.85, medium: 1, large: 1.22 }[v || cfg.uiScale || 'medium'] || 1;
  document.documentElement.style.setProperty('--ui-scale', s);
  /* Keep the resized pet and dock on screen. */
  if (typeof restorePetPos === 'function') restorePetPos();
  if (typeof _syncSidebar === 'function') _syncSidebar();
}
function applyFontScale(v) {
  const scale = { small: 0.88, medium: 1, large: 1.15 }[v || cfg.fontScale || 'medium'] || 1;
  const style = document.documentElement.style;
  if (style.getPropertyValue('--font-scale') === String(scale)) return;
  style.setProperty('--font-scale', scale);
  if (typeof reportNativeAppearance === 'function') reportNativeAppearance();
  window.dispatchEvent(new CustomEvent('soduwork-font-scale', {detail: scale}));
}
/* Hide only the pet character; keep the dock and panels available. */
function applyPetVisible() {
  const p = document.getElementById('pet');
  if (!p) return;                       /* Workspace windows have no desktop pet. */
  /* Visibility follows the persisted preference; no temporary override is applied. */
  const on = cfg.petVisible === true;
  globalThis.syncCompanionLayer?.();
  p.style.display = on ? '' : 'none';
  if (!on) globalThis.CompanionMenu?.close();
  if (!on && typeof hidePetBubble === 'function') hidePetBubble();
  if (typeof SoduWorkPetSkin !== 'undefined') SoduWorkPetSkin.sync();
  globalThis.CompanionHost?.sync?.();
  if (typeof _syncSidebar === 'function') _syncSidebar();
}
/* Refresh dock visibility through _syncSidebar, the shared visibility decision point. */
function applyDockVisible() {
  if (typeof _syncSidebar === 'function') _syncSidebar();
}
/* Refresh form values when tray actions change the same preferences. */
function syncDeskFlagChks() {
  [['dockVisibleChk', 'dockVisible'], ['petVisibleChk', 'petVisible'],
   ['trayVisibleChk', 'trayVisible']].forEach(([id, key]) => {
    const el = document.getElementById(id);
    if (el) el.checked = key === 'trayVisible' ? cfg[key] !== false : cfg[key] === true && (key !== 'dockVisible' || cfg.tasksOn !== false);
  });
}

/*
 * The main process owns installers and exit permissions; the view exposes status and
 * controlled actions. Waiting means the Runner has stopped accepting work and is draining
 * active tasks.
 */
let _clientUpdateState = { state: 'idle' };
/*
 * Translate sentence fragments before composing dynamic DOM text; whole-node dictionary
 * lookup cannot translate arbitrary concatenations.
 */
const _clientUpdateText = value => (globalThis.SoduWorkI18n &&
  typeof SoduWorkI18n.translateText === 'function' ? SoduWorkI18n.translateText(value) : value) || value;
const _clientUpdateLabels = {
  idle: '尚未检查', checking: '正在检查', current: '已是最新',
  available: '发现新版本', downloading: '正在下载', downloaded: '等待安装',
  waiting: '安全等待中', installing: '正在安装', installed: '更新完成',
  deferred: '已安全延后', failed: '更新失败', manual: '需要手动更新',
  development: '开发模式',
};
function _clientUpdateDetail(status) {
  const state = String(status.state || 'idle');
  const current = status.currentVersion ? ('当前 SoduWork ' + status.currentVersion) : '';
  const target = status.targetVersion ? (' SoduWork ' + status.targetVersion) : '';
  if (state === 'waiting') {
    const count = Array.isArray(status.blockers) ? status.blockers.filter(item => item?.kind !== 'drain-barrier').length : 0;
    return count ? '已停止接收新的本机工作，正在等待 ' + count + ' 项工作结束；现有任务不会中断。'
      : '正在确认当前工作已结束。';
  }
  if (state === 'downloading') return '正在安全下载' + target + ' · ' + Number(status.progress || 0) + '%';
  if (state === 'downloaded') return current + ' →' + target + '；新版本已下载并通过校验，但尚未安装。';
  if (state === 'installing') return '任务已排空，正在安装' + target + '。';
  if (state === 'deferred') return status.error || '当前工作继续运行；稍后可重新发起安全安装。';
  if (state === 'failed' || state === 'manual') return status.error || '请检查更新配置后重试。';
  if (state === 'current') return '当前 SoduWork ' + (status.currentVersion || '') + ' 已是最新版本。';
  if (state === 'installed') return target + ' 已安装完成。';
  if (state === 'development') return '开发运行不执行完整客户端在线安装。';
  if (state === 'checking') return '正在向当前后台环境确认可用版本…';
  return '任务执行中不会被升级打断；安装前会自动等待 Runner 排空。';
}
function _paintClientUpdateStatus(status) {
  _clientUpdateState = status && typeof status === 'object' ? status : { state: 'idle' };
  const state = String(_clientUpdateState.state || 'idle');
  const progressView = window.ClientUpdateView?.describe(_clientUpdateState);
  const badge = document.getElementById('clientUpdateBadge');
  const dot = document.getElementById('clientUpdateDot');
  const title = document.getElementById('clientUpdateTitle');
  const detail = document.getElementById('clientUpdateDetail');
  const action = document.getElementById('clientUpdateAction');
  const blockers = document.getElementById('clientUpdateBlockers');
  if (!badge || !dot || !title || !detail || !action || !blockers) return;
  badge.textContent = _clientUpdateText(progressView?.title || _clientUpdateLabels[state] || state);
  badge.className = 'client-update-badge is-' + state;
  dot.className = 'client-update-dot is-' + state;
  const current = String(_clientUpdateState.currentVersion || '').trim();
  const baseTitle = progressView?.title || (state === 'waiting' ? '正在保护当前工作' :
    state === 'failed' ? '客户端更新没有完成' :
    state === 'current' ? '当前版本已就绪' :
    state === 'installed' ? '客户端已更新' :
    (_clientUpdateLabels[state] || '客户端更新'));
  const headline = _clientUpdateText(baseTitle);
  const version = current ? _clientUpdateText('当前版本') + ' ' + current : '';
  title.textContent = version && headline === badge.textContent ? version : [headline, version].filter(Boolean).join(' · ');
  detail.textContent = _clientUpdateText(progressView?.detail || _clientUpdateDetail(_clientUpdateState)) +
    (!progressView && _clientUpdateState.actionMessage ? ' ' + _clientUpdateState.actionMessage : '');
  window.ClientUpdateView?.renderProgress(document.getElementById('clientUpdateProgress'), _clientUpdateState);
  const busy = progressView?.active || ['checking', 'downloading', 'waiting', 'installing'].includes(state);
  const installable = ['downloaded', 'deferred'].includes(state) &&
    Boolean(_clientUpdateState.targetVersion);
  action.disabled = _clientUpdateState.restartRequired === true || (busy && state !== 'waiting');
  action.textContent = _clientUpdateState.restartRequired ? _clientUpdateText('需要重启 SoduWork') :
    state === 'waiting' ? '取消本次等待' :
    progressView?.active ? (progressView.percent == null ? '更新进行中' : progressView.percent + '%') :
    state === 'downloading' ? (Number(_clientUpdateState.progress || 0) + '%') :
    state === 'installing' ? '正在安装' :
    installable ? _clientUpdateText(progressView?.installAction || '安全安装') : '检查更新';
  blockers.replaceChildren();
  const rows = Array.isArray(_clientUpdateState.blockers) ?
    _clientUpdateState.blockers : [];
  blockers.hidden = !['waiting', 'deferred'].includes(state) || !rows.length;
  rows.forEach((item) => {
    const row = document.createElement('div');
    const mark = document.createElement('i');
    const text = document.createElement('span');
    text.textContent = item?.kind === 'app-attachment' ? _clientUpdateText(item.title)
      : String(item && item.title || '正在执行的工作');
    text.title = text.textContent;
    row.append(mark, text);
    const local = item.kind === 'conversation' && item.ref;
    const task = item.kind === 'runner-session' && item.taskId;
    if (state === 'waiting' && local && soduWorkAPI.resolveClientUpdate) {
      const stop = document.createElement('button');
      stop.type = 'button'; stop.textContent = '停止工作';
      stop.addEventListener('click', async () => {
        stop.disabled = true;
        try { _paintClientUpdateStatus(await soduWorkAPI.resolveClientUpdate({
          kind: item.kind, id: item.ref || item.id,
        })); } catch (error) {
          _paintClientUpdateStatus({ ..._clientUpdateState, actionMessage: String(error.message || error) });
        }
      });
      row.appendChild(stop);
    }
    if (local || task) {
      const view = document.createElement('button');
      view.type = 'button'; view.textContent = local ? '打开会话' : '查看任务';
      view.addEventListener('click', () => {
        closeSettings();
        if (local && window.WorkspaceHost) WorkspaceHost.open('create', { tab: 'chat', chatId: item.id });
        else if (task && typeof openDetailEntry === 'function') openDetailEntry(item.taskId);
        else if (task && typeof openDetail === 'function') openDetail(item.taskId);
      });
      row.appendChild(view);
    }
    blockers.appendChild(row);
  });
  if (rows.length) {
    const help = document.createElement('p');
    help.textContent = '工作结束后会自动继续安装。无需继续的工作可点「停止工作」；停止失败或找不到任务时，可先取消本次等待，再到任务中心处理或联系管理员检查执行机。';
    blockers.appendChild(help);
  }
}
async function _refreshClientUpdateStatus() {
  if (!(window.soduWorkAPI && soduWorkAPI.clientUpdateStatus)) return;
  try { _paintClientUpdateStatus(await soduWorkAPI.clientUpdateStatus()); }
  catch (error) {
    _paintClientUpdateStatus({ state: 'failed',
      error: '更新状态暂时不可用：' + String(error.message || error) });
  }
}
function _bindClientUpdateStatus() {
  const action = document.getElementById('clientUpdateAction');
  if (!action || !(window.soduWorkAPI && soduWorkAPI.clientUpdateStatus)) return;
  if (soduWorkAPI.onClientUpdateStatus) {
    soduWorkAPI.onClientUpdateStatus((status) => _paintClientUpdateStatus(status));
  }
  action.addEventListener('click', async () => {
    action.disabled = true;
    try {
      const state = String(_clientUpdateState.state || '');
      if (state === 'waiting' && soduWorkAPI.resolveClientUpdate) {
        _paintClientUpdateStatus(await soduWorkAPI.resolveClientUpdate({ action: 'cancel-wait' }));
        return;
      }
      const installable = ['downloaded', 'deferred'].includes(state) &&
        Boolean(_clientUpdateState.targetVersion);
      const next = installable && soduWorkAPI.installClientUpdate
        ? await soduWorkAPI.installClientUpdate()
        : await soduWorkAPI.checkClientUpdate({ interactive: true });
      _paintClientUpdateStatus(next || {});
    } catch (error) {
      _paintClientUpdateStatus({ ..._clientUpdateState, state: 'failed',
        error: String(error.message || error) });
    }
  });
  void _refreshClientUpdateStatus();
}

function applyTitlebarMotion() {
  globalThis.SkinFlow?.sync();
}

/* ---------- 表单绑定 ---------- */
function _bindSettingsEvents() {
  _bindAppSeg('visualStyleSeg', 'style', value => {
    cfg.visualStyle = value;
    globalThis.SkinFlow?.styleChosen();
    saveCfg('visualStyle');
  });
  document.getElementById('titlebarMotion')?.addEventListener('change', event => {
    cfg.titlebarMotion = event.target.checked;
    applyTitlebarMotion();
    saveCfg('titlebarMotion');
  });
  _bindAppSeg('scaleSeg', 'scale', v => {
    cfg.uiScale = v; saveCfg('uiScale');
    applyScale(v);
  });
  _bindAppSeg('fontSeg', 'font', v => {
    cfg.fontScale = v; saveCfg('fontScale');
    applyFontScale(v);
  });
  const localeSelect = document.getElementById('localeSelect');
  if (localeSelect) localeSelect.addEventListener('change', () => {
    const value = localeSelect.value;
    if (globalThis.SoduWorkI18n && typeof SoduWorkI18n.setLocale === 'function') SoduWorkI18n.setLocale(value);
    _applyLocaleUI();
    if (typeof render === 'function') render();
  });
  _bindWorkRoot();
  _bindAccount();

  /* Persist desktop-pet visibility and broadcast it to the overlay window. */
  const pv = document.getElementById('petVisibleChk');
  if (pv) {
    pv.checked = cfg.petVisible === true;
    pv.addEventListener('change', () => {
      cfg.petVisible = pv.checked;
      saveCfg('petVisible');
      applyPetVisible();
    });
  }
  const dv = document.getElementById('dockVisibleChk');
  if (dv) {
    dv.checked = cfg.dockVisible === true && cfg.tasksOn !== false;
    dv.addEventListener('change', () => {
      cfg.dockVisible = dv.checked; cfg.tasksOn = true; saveCfg('dockVisible', 'tasksOn');
      applyDockVisible();
    });
  }
  const trayLabel = document.getElementById('trayLabel');
  if (trayLabel && /Mac/.test(navigator.platform)) trayLabel.textContent = '菜单栏图标';
  const tv = document.getElementById('trayVisibleChk');
  if (tv) {
    tv.checked = cfg.trayVisible !== false;
    tv.addEventListener('change', () => {
      cfg.trayVisible = tv.checked; saveCfg('trayVisible');
    });
  }
}
function _bindAccount() {
  const input = document.getElementById('boxNameInput');
  const btn = document.getElementById('boxNameSave');
  if (!input || !btn) return;
  input.value = (typeof User !== 'undefined' && User.name) || '';
  btn.addEventListener('click', async () => {
    const v = String(input.value || '').trim();
    if (!v) { petSay('名字不能为空哦'); return; }
    btn.disabled = true;
    try {
      const result = await SoduWorkAPI.registerClient({ deviceName: v });
      if (!result || result.ok === false || result.activationRequired) { petSay('保存失败'); return; }
      await User.setName(v);
      if (input.value.trim() === v) {
        input.value = v;
        input.dispatchEvent(new Event('device-name-saved'));
      }
      petSay('叫我「' + v + '」就行~');
      window.AccountCenter?.refreshDevices?.();
      _refreshBindNote();
    } catch (e) { petSay('保存失败'); }
    finally { btn.disabled = false; }
  });
  _refreshBindNote();
}
/* Read device binding from capability data, including meName and orgName. */
let bindingRequest = 0;
async function _refreshBindNote() {
  const note = document.getElementById('boxBindNote');
  if (!note) return;
  const scope = () => {
    const api = window.SoduWorkAPI;
    return [api?.hubBase?.(), api?.clientAuthSnapshot?.()?.user?.id].join('|');
  };
  const owner = scope();
  const state = note.querySelector('[data-bind-state]');
  if (!state) return;
  const request = ++bindingRequest;
  const show = (field, value) => {
    const node = note.querySelector('[data-bind-' + field + ']');
    node.textContent = value || '';
    node.parentElement.hidden = !value;
  };
  // Clear the previous account before waiting for the new capability snapshot.
  state.hidden = false;
  state.textContent = _clientUpdateText('绑定信息加载中…');
  for (const key of ['user', 'org', 'role', 'id']) show(key, '');
  let cap;
  try { cap = await window.SoduWorkAPI?.getTeamCapability?.(); }
  catch (_) { /* A disconnected device can still display its own ID. */ }
  if (request !== bindingRequest || owner !== scope()) return;
  if (cap?.assigned) {
    state.hidden = true;
    show('user', cap.meName || _clientUpdateText('已绑定用户'));
    show('org', cap.orgName);
    show('role', _clientUpdateText(cap.canManage ? '管理者' : '成员'));
  } else {
    state.textContent = _clientUpdateText(cap
      ? '后台绑定：未绑定 · 管理员可在 SoduWork 管理端分配归属' : '后台绑定：未连接');
  }
  show('id', typeof User !== 'undefined' && User.id);
}
window.refreshPersonalAccountBinding = function () {
  const input = document.getElementById('boxNameInput');
  if (input && input !== document.activeElement) input.value = (typeof User !== 'undefined' && User.name) || '';
  return _refreshBindNote();
};

/* Share the selected local folder with the library, project dispatch and new
   conversations. Keep the existing local and native preference stores aligned. */
const _WORK_ROOT_KEY = 'soduwork_work_root';

/* Native sessions own the working directory. Keep a synchronous mirror for
   requirement builders, without overwriting a choice made during the read. */
async function _ensureDefaultWorkRoot() {
  try {
    if (typeof soduWorkAPI === 'undefined') return;
    const bridge = soduWorkAPI.conversationSession || soduWorkAPI.piSession;
    const previous = workRoot();
    const native = await bridge?.workdir?.();
    const output = document.getElementById('workRootPath');
    let root = native?.ok ? native.dir : '';
    if (previous && native?.configured === false && root !== previous) {
      // Only migrate a pre-existing explicit selection, never a generated legacy default.
      const legacy = await soduWorkAPI.getDefaultWorkRoot?.();
      if (workRoot() !== previous) return;
      if (legacy && previous !== legacy && bridge.saveWorkdir) {
        const saved = await bridge.saveWorkdir(previous, { onlyIfUnset: true });
        if (!saved?.ok) return;
        root = saved.dir;
      }
    }
    if (!root) root = previous || await soduWorkAPI.getDefaultWorkRoot?.();
    if (!root || workRoot() !== previous) return;
    if (root !== previous) localStorage.setItem(_WORK_ROOT_KEY, root);
    if (output) output.title = output.value = root;
  } catch (e) { /* Leave the existing choice intact when IPC is unavailable. */ }
}
_ensureDefaultWorkRoot();

function _bindWorkRoot() {
  const output = document.getElementById('workRootPath');
  const open = document.getElementById('workRootOpen');
  const btn = document.getElementById('workRootSave');
  const note = document.getElementById('workRootNote');
  if (!output || !btn) return;
  const KEY = _WORK_ROOT_KEY;
  output.title = output.value = workRoot();
  window.addEventListener?.('storage', event => {
    if (event.key === KEY) output.title = output.value = workRoot();
  });
  open?.addEventListener('click', async () => {
    if (btn.disabled || open.disabled) return;
    open.disabled = true;
    try {
      const bridge = window.soduWorkAPI?.conversationSession || window.soduWorkAPI?.piSession;
      const result = await bridge?.openWorkdir?.();
      if (note) note.textContent = result?.ok ? '' : _clientUpdateText('无法打开工作目录，请检查文件夹是否可用。');
    } catch {
      if (note) note.textContent = _clientUpdateText('无法打开工作目录，请检查文件夹是否可用。');
    } finally {
      open.disabled = false;
    }
  });

  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    const bridge = typeof soduWorkAPI !== 'undefined' &&
      (soduWorkAPI.conversationSession || soduWorkAPI.piSession);
    if (!bridge?.pickWorkdir || !bridge?.saveWorkdir) {
      if (note) note.textContent = _clientUpdateText('请在桌面客户端选择文件夹');
      return;
    }
    btn.disabled = true;
    try {
      const result = await bridge.pickWorkdir({ defaultPath: workRoot(), persist: false });
      if (result?.canceled) return;
      const dir = String(result?.dir || '').trim();
      if (!result?.ok || !dir) {
        if (note) note.textContent = _clientUpdateText(result?.reason || '未能选择文件夹，请重试');
        return;
      }
      const previous = workRoot();
      localStorage.setItem(KEY, dir);
      try {
        const saved = await bridge.saveWorkdir(dir);
        if (!saved?.ok) throw new Error('Work directory was not saved');
      } catch (e) {
        previous ? localStorage.setItem(KEY, previous) : localStorage.removeItem(KEY);
        throw e;
      }
      output.title = output.value = dir;
      if (note) note.textContent = _clientUpdateText('工作目录已保存');
    } catch (e) {
      if (note) note.textContent = _clientUpdateText('无法保存工作目录，请重试');
    } finally {
      btn.disabled = false;
    }
  });
}
/* Expose the current workspace root in both renderer windows for execution-path construction. */
function workRoot() {
  try { return localStorage.getItem('soduwork_work_root') || ''; } catch (e) { return ''; }
}

function _bindAppSeg(segId, key, cb) {
  const seg = document.getElementById(segId);
  if (!seg) return;
  seg.querySelectorAll('button').forEach(b => {
    b.addEventListener('click', () => {
      _syncSeg(segId, key, b.getAttribute('data-' + key));
      cb(b.getAttribute('data-' + key));
    });
  });
}

/*
 * Initialize both windows on DOM readiness. Form binding is inert without settings DOM;
 * global scale, font, and pet-visibility effects still apply.
 */
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', _initSettings);
} else {
  _initSettings();
}
function _initSettings() {
  _bindSettingsEvents();
  _bindClientUpdateStatus();
  applyTitlebarMotion();
  applyScale();        /* 应用保存的桌面组件大小 */
  applyFontScale();    /* 字体大小是独立一档（用户定） */
  applyPetVisible();   /* 桌宠显隐（设置项） */
  // Late saved preferences must refresh the originating renderer as well as
  // the main-process cache; omitted widget flags retain their hidden defaults.
  const syncVisibility = () => {
    applyTitlebarMotion();
    applyPetVisible();
    applyDockVisible();
    syncDeskFlagChks();
    window.WinSync?.reportFlags?.();
  };
  window.addEventListener('soduwork-config-hydrated', syncVisibility);
  window.addEventListener('soduwork-store-hydrated', syncVisibility);
  _syncSeg('scaleSeg', 'scale', cfg.uiScale || 'medium');
  _syncSeg('fontSeg', 'font', cfg.fontScale || 'medium');
  _syncLocaleSelect((cfg && cfg.locale) || (globalThis.SoduWorkI18n && SoduWorkI18n.getLocale && SoduWorkI18n.getLocale()) || 'zh-CN');
  _applyLocaleUI();
  window.addEventListener('soduwork-locale-change', () => {
    _applyLocaleUI();
    if (_clientUpdateState && typeof _clientUpdateState === 'object') _paintClientUpdateStatus(_clientUpdateState);
  });
  const sc = document.getElementById('settingsClose');
  if (sc) sc.addEventListener('click', closeSettings);
}
