/* Local checks for the first message with the selected Agent and location. */
(function (global) {
  'use strict';
  let notice;
  const tx = text => global.SoduWorkI18n?.translateText?.(text) || text;

  function snapshot() {
    const runtime = global.ComposeRuntime?.availability?.() || {};
    const model = global.ComposeModelPicker?.modelReadiness?.() || 'checking';
    const runtimeUnavailable = !runtime.checking && !runtime.unverified && runtime.ok === false;
    return { runtime, model, runtimeUnavailable };
  }

  function action(state) {
    if (state.model === 'empty') return ['models', '还没有可用于对话的模型。', '打开模型目录'];
    if (state.model === 'choose') return ['choose', '当前模型不可用，请选择可用模型。', '选择模型'];
    if (state.runtimeUnavailable && global.ComposeRuntime?.location?.() !== 'cloud') {
      return ['agents', '当前执行底座不可用。', '设置执行底座'];
    }
    if (state.model === 'unknown' || (state.runtime.unverified && state.runtime.ok === false)) {
      return ['retry', '暂时无法确认对话配置。', '重新检查'];
    }
    return null;
  }

  function paint() {
    if (!notice) return;
    const next = action(snapshot());
    notice.hidden = !next;
    if (next) {
      const [id, message, label] = next;
      const button = notice.querySelector('button'), text = notice.querySelector('span');
      button.dataset.action = id;
      if (text.textContent !== tx(message)) text.textContent = tx(message);
      if (button.textContent !== tx(label)) button.textContent = tx(label);
    }
  }

  function bind(panel) {
    const element = panel?.querySelector?.('.cp-first-chat-notice');
    if (!element || notice === element) return;
    notice = element;
    notice.querySelector('button').addEventListener('click', event => {
      const id = event.currentTarget.dataset.action;
      if (id === 'retry') {
        void global.ComposeRuntime?.refreshAccess?.();
        void global.ComposeModelPicker?.refresh?.(true);
      } else if (id === 'choose') document.getElementById('cpModelBtn')?.click();
      else global.WorkspaceHost?.open?.(id);
    });
    paint();
  }

  function canStart() {
    const state = snapshot();
    return !state.runtimeUnavailable && state.model !== 'empty' && state.model !== 'choose';
  }

  global.addEventListener?.('soduwork-locale-change', paint);
  global.FirstChatReadiness = { bind, paint, canStart };
})(window);
