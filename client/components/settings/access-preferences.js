/* Device-local access preference. The main process owns storage and consent. */
(function (global) {
  'use strict';
  let state = { mode: 'standard', revision: 0 }, loaded = false, saving = false, serial = 0, pending;
  const listeners = new Set();
  const api = () => global.soduWorkAPI?.accessPreferences;
  const t = text => global.SoduWorkI18n?.getLocale?.() === 'zh-CN' ? text : global.SoduWorkI18n?.t?.(text) || text;
  function paint(message = '', error = false) {
    const host = document.getElementById('defaultAccessModes');
    if (!host) return;
    host.setAttribute('aria-busy', String(saving || !loaded));
    host.querySelectorAll('[data-default-access]').forEach(button => {
      const selected = button.dataset.defaultAccess === state.mode;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-checked', String(selected));
      button.disabled = saving || !loaded;
    });
    const note = document.getElementById('defaultAccessStatus');
    if (note) {
      note.hidden = loaded && !message && !saving && !error && !state.needsDefaultConfirmation && state.mode !== 'full';
      note.textContent = t(message || (saving ? '正在保存…' : state.needsDefaultConfirmation
        ? '旧版完全访问的授权范围不明确。新对话暂用标准权限，请在此确认新的默认模式。' : state.mode === 'full'
        ? '新建对话将默认完全访问，请仅执行可信任的任务。' : '此设备的新对话使用此模式。已开始的对话保留各自的权限。'));
      note.classList.toggle('is-error', error);
      note.classList.toggle('is-full', state.mode === 'full' && !error);
    }
  }
  function accept(value) {
    if (!['standard', 'readonly', 'full'].includes(value?.mode) || !Number.isSafeInteger(value.revision)) return;
    state = { mode: value.mode, revision: value.revision, needsDefaultConfirmation: value.needsDefaultConfirmation === true }; loaded = true;
    paint(); listeners.forEach(listener => listener({ ...state }));
  }
  async function refresh() {
    if (pending) return pending;
    const seq = ++serial;
    pending = Promise.resolve().then(() => api()?.get()).then(reply => {
      if (!reply?.ok) throw Error(reply?.reason || '无法读取默认授权模式，请重试');
      if (seq === serial) accept(reply);
      return loaded ? { ...state } : null;
    }).catch(error => { paint(error.message, true); return null; }).finally(() => { pending = null; });
    return pending;
  }
  async function choose(mode, button) {
    if (saving || !loaded || (state.mode === mode && !state.needsDefaultConfirmation)) return;
    saving = true; ++serial; paint();
    try {
      const rect = button.getBoundingClientRect();
      const reply = await api().set(mode, state.revision, {
        left: rect.left, top: rect.top, width: rect.width, height: rect.height,
      });
      if (reply?.ok) accept(reply);
      else if (!reply?.cancelled) {
        if (reply?.mode) accept(reply);
        throw Error(reply?.reason || '默认授权模式未保存，请重试');
      }
      saving = false; paint();
    } catch (error) { saving = false; paint(error.message, true); }
  }
  const host = document.getElementById('defaultAccessModes');
  host?.addEventListener('click', event => {
    const button = event.target.closest('[data-default-access]');
    if (button && !button.disabled) void choose(button.dataset.defaultAccess, button);
  });
  api()?.onChange?.(value => { ++serial; accept(value); });
  global.addEventListener?.('soduwork-locale-change', () => paint());
  global.AccessPreferences = Object.freeze({ refresh,
    ready: () => loaded ? Promise.resolve({ ...state }) : refresh(),
    snapshot: () => ({ ...state, loaded }),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  });
  void refresh();
})(window);
