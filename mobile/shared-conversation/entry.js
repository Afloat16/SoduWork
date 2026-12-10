(function (global) {
  'use strict';
  const bridge = global.SoduWorkMobileBridge;
  let noticeTimer, disposed = false;
  function appearance(value) {
    global.SoduWorkI18n?.setLocale(value.locale === 'en-US' ? 'en-US' : 'zh-CN', {persist: false, broadcast: false});
    document.documentElement.dataset.showBrandMark = String(value.showBrandMark === true);
    document.documentElement.dataset.theme = value.dark ? 'dark' : 'light';
    document.documentElement.dataset.accent = ['brand', 'green', 'neutral'].includes(value.accent) ? value.accent : 'blue';
  }
  global.petSay = message => {
    const node = document.getElementById('conversationNotice');
    node.textContent = message; node.hidden = false;
    clearTimeout(noticeTimer); noticeTimer = setTimeout(() => {node.hidden = true;}, 7000);
  };
  function startupFailure(error, retry, label = '重新打开') {
    if (disposed) return;
    const node = document.getElementById('conversationBoot');
    if (!node) {global.petSay(error.message); return;}
    node.textContent = '对话暂时无法打开：' + error.message;
    const button = document.createElement('button'); button.textContent = label;
    button.onclick = () => {button.disabled = true; retry();}; node.appendChild(button);
  }
  async function start() {
    try {
      const session = global.soduWorkAPI?.conversationSession;
      if (['open', 'snapshot', 'send', 'conversationRuntimes', 'selectAgent', 'selectModel'].some(key => typeof session?.[key] !== 'function')) {
        throw Error('对话资源版本不一致，请载入更新后重新打开');
      }
      const info = await bridge.call('ready');
      if (disposed) return;
      global.SoduWorkMobileSession.initialize(info.scope, info.identity || info.scope);
      global.SoduWorkComposerProjects?.initialize(info);
      void global.SoduWorkRecentPhotos?.initialize(info.personalConversation ? '' : info.identity || info.scope || '');
      const createPlugin = !info.taskId && info.initialAction === 'work.plugin.create';
      global.SoduWorkMobileInitialPluginPending = !info.taskId && (Boolean(info.initialPlugin) || createPlugin);
      const initialTarget = info.initialPlugin?.target || info.pluginImprovementTarget;
      if (!info.taskId && initialTarget) {
        global.SoduWorkMobileSession.setDraftTarget(initialTarget);
      }
      await global.SoduWorkMobileDrafts.initialize(info);
      if (disposed) return;
      global.SoduWorkMobilePersonalConversation = info.personalConversation === true;
      global.SoduWorkMobileExecutionMode = info.executionMode === 'local-test' ? 'local-test' : 'cloud';
      global.SoduWorkMobilePluginAuthoring = info.pluginAuthoring === true;
      // Only an explicitly confirmed new conversation discards its old draft.
      if (!info.taskId && info.clearNewDraft) global.NativeChat.clearDraft('new');
      appearance(info);
      let newDirectory;
      if (info.taskId) {
        // Labels belong to the authorized catalog. Failure must not block
        // access to a saved conversation when its executor is offline.
        void global.SoduWorkMobileSession.directory().catch(() => {});
        await global.NativeChat.enter('', info.taskId, {chatTitle: info.title});
      }
      else {
        const directory = global.soduWorkAPI.conversationSession.runtimes();
        newDirectory = directory;
        // A cached result can settle this turn. A network request must never
        // hold the editor open: sends are gated until the real target arrives.
        let data = null;
        directory.then(value => {data = value;}, () => {});
        await Promise.resolve();
        if (disposed) return;
        const prepare = value => {
          const adapterId = initialTarget ? 'pi' : value?.runtimes?.[0]?.id || 'pi';
          const model = global.SoduWorkMobileSelection.defaultModel(global.SoduWorkMobileSession.peekDirectory(), adapterId);
          global.NativeChat.prepare({adapterId, modelName: model?.name || '', modelLabel: model?.label || ''});
          document.getElementById('nchatInput')?.dispatchEvent(new Event('input', {bubbles: true}));
        };
        prepare(data);
        if (!data) {
          global.SoduWorkMobileDefaultRuntimePending = true;
          void directory.then(value => {
            if (disposed) return;
            // No task can be sent with the temporary desktop Pi default.
            // prepare preserves the editor and only updates an unbound view.
            prepare(value);
          }).catch(error => {
            if (!disposed) global.petSay('执行底座暂时无法读取：' + error.message);
          }).finally(() => {global.SoduWorkMobileDefaultRuntimePending = false;});
        }
      }
      if (disposed) return;
      const input = document.getElementById('nchatInput');
      if (Object.prototype.hasOwnProperty.call(info, 'initialDraft')) {
        input.value = String(info.initialDraft);
      } else {
        global.SoduWorkMobileDrafts.suggest(input, info);
      }
      global.SoduWorkMobileDrafts.restore?.();
      if (info.initialLibraryCount > 0) {
        const transfer = new DataTransfer();
        for (let index = 0; index < info.initialLibraryCount; index++) {
          const file = await bridge.call('initialLibraryFile', { index });
          if (disposed) return;
          const bytes = Uint8Array.from(atob(file.data), c => c.charCodeAt(0));
          transfer.items.add(new File([bytes], file.name, {type: file.contentType || 'application/octet-stream'}));
        }
        const picker = document.getElementById('nchatFile');
        picker.files = transfer.files;
        picker.dispatchEvent(new Event('change', {bubbles:true}));
      }
      // PC mounts can assign a restored value after binding the hint rail.
      // Reconcile both restored and empty editors before revealing the page.
      input.dispatchEvent(new Event('input', {bubbles: true}));
      input.setAttribute('aria-label', '输入工作要求');
      input.setAttribute('enterkeyhint', 'enter');
      const reportDraft = () => {
        global.NativeChat.rememberComposerDraft();
        Promise.resolve(global.SoduWorkMobileDrafts.flush()).catch(() => {});
        if (!global.SoduWorkMobileDrafts.changed) {
          void bridge.call('draft', {text: input.value,
            actionId: global.SoduWorkMobileComposerActions?.selected?.() || ''}).catch(() => {});
        }
      };
      input.addEventListener('input', reportDraft);
      input.addEventListener('change', reportDraft);
      global.addEventListener('soduwork:composer-selection', reportDraft);
      global.addEventListener('pagehide', () => global.removeEventListener('soduwork:composer-selection', reportDraft), {once: true});
      if (!info.taskId && info.pluginImprovementTarget) {
        // Wait for the final mount after a slow directory; never select into
        // the temporary composer that prepare() may replace.
        void newDirectory.then(() => {
          if (!disposed) return global.SoduWorkMobileComposerActions.improve();
        })
          .then(() => {if (!disposed) reportDraft();})
          .catch(error => {if (!disposed) global.petSay(error.message);});
      }
      if (!info.taskId && info.initialAction && !createPlugin) {
        // Only an explicit module entry selects a mode. Typed slash text still
        // goes through the original PC menu and is never inferred as a command.
        void global.SoduWorkMobileComposerActions.select(info.initialAction)
          .then(() => {if (!disposed) reportDraft();})
          .catch(error => {if (!disposed) global.petSay(error.message);});
      }
      if (!info.taskId && (info.initialPlugin || createPlugin)) {
        void newDirectory.then(() => {
          if (disposed) return;
          if (createPlugin) return global.SoduWorkMobileComposerActions.select(info.initialAction, {preserveDraft:true});
          return global.SoduWorkMobileComposerActions.usePlugin(info.initialPlugin);
        }).then(() => {if (!disposed) reportDraft();})
          .catch(error => {if (!disposed) global.petSay(error.message);})
          .finally(() => {global.SoduWorkMobileInitialPluginPending = false;});
      }
      reportDraft();
      // Preserve the existing editor when opening controls. No focus-driven
      // replacement of the input or its containing DOM is performed.
      let restoreEditor = false;
      const modelPop = document.querySelector('#nchatModel .nmodel-pop');
      const modelObserver = new MutationObserver(() => {
        if (modelPop.hidden && restoreEditor) {restoreEditor = false; input.focus({preventScroll: true});}
      });
      modelObserver.observe(modelPop, {attributes: true, attributeFilter: ['hidden']});
      global.addEventListener('pagehide', () => modelObserver.disconnect(), {once: true});
      document.addEventListener('pointerdown', event => {
        if (!event.target.closest('#nchatModel')) restoreEditor = false;
        else if (document.activeElement === input) restoreEditor = true;
        if (event.target.closest('.wc-toolbar,.nmodel-pop,.nchat-access-pop,.wc-more-pop') &&
            !event.target.closest('input,textarea,[contenteditable]') && event.pointerType === 'mouse') event.preventDefault();
      });
      const theme = bridge.listen(message => {
        if (message.event === 'suspend-input') document.activeElement?.blur();
        if (message.event === 'appearance') appearance(message);
      });
      global.addEventListener('pagehide', theme, {once: true});
      if (info.nativeComposer === true) global.SoduWorkNativeComposer.start();
      else global.SoduWorkWebComposerActions?.start();
      if (info.taskId) global.SoduWorkMobileAcceptance?.start(info.taskId);
      const finish = async () => {
        try {
          if (info.initialLibraryCount > 0) {
            await global.SoduWorkMobileDrafts.flush();
            await bridge.call('initialLibraryReady', {count: info.initialLibraryCount});
            if (disposed) return;
          }
          document.documentElement.dataset.conversationReady = 'true';
          document.getElementById('conversationBoot').remove();
        } catch (error) {
          // The host may have accepted a receipt whose reply was lost. Retry
          // only that receipt, keeping the already loaded editor and files.
          startupFailure(error, () => {void finish();}, '重试');
        }
      };
      await finish();
    } catch (error) {
      startupFailure(error, () => location.reload());
    }
  }
  global.addEventListener('pagehide', () => {disposed = true; global.SoduWorkMobileSession.dispose(); clearTimeout(noticeTimer);}, {once: true});
  void start();
})(window);
