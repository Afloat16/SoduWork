/* Conversation environment and discovery handlers. No execution lifecycle state. */
const path = require('path');
const fs = require('fs');
const { shell } = require('electron');
const capabilities = require('../conversation/capabilities');
const conversationTitles = require('../conversation/titles');
const { documents } = require('../source-windows-profile.cjs');

const CAPABILITY_TIMEOUT_MS = 12000;
const CAPABILITY_WARMUP_TIMEOUT_MS = 8000;
function _withTimeout(value, timeoutMs, message) {
  let timer;
  const cancel = typeof clearTimeout === 'function' ? clearTimeout : () => {};
  if (typeof setTimeout !== 'function') return Promise.resolve(value);
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(message);
      error.code = 'CAPABILITY_TIMEOUT';
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([Promise.resolve(value), timeout]).finally(() => cancel(timer));
}

function awaitOpen(promise, timeoutMs, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(label);
      error.code = 'SODUWORK_OPEN_TIMEOUT';
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
/* Read shared persisted session and workspace settings from the current app at call time. */
function createConfiguration(getApp) {
  const CONF = () => path.join(getApp().getPath('userData'), 'chat-config.json');
  function _conf() {
    try { return JSON.parse(fs.readFileSync(CONF(), 'utf8')) || {}; } catch (e) { return {}; }
  }
  function _saveConf(patch) {
    const next = { ..._conf(), ...patch };
    try { fs.writeFileSync(CONF(), JSON.stringify(next, null, 2), 'utf8'); } catch (e) { /* Continue if optional persistence fails. */ }
    return next;
  }
  function workDir(app, { create = true } = {}) {
    const saved = String(_conf().workDir || '');
    const dir = saved || path.join(documents(app), 'SoduWork');
    if (!create) return dir;
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* Let the caller report directory-creation failure. */ }
    return dir;
  }
  function _defaultCwd(app) { return workDir(app); }
  function _newSessionCwd(app, ref, opts) {
    const chosen = String((opts && opts.cwd) || '').trim();
    if (chosen) {
      const dir = path.resolve(chosen);
      const stat = fs.statSync(dir);
      if (!stat.isDirectory()) throw new Error('所选工作位置不是文件夹');
      return dir;
    }
    const base = workDir(app), parent = path.join(base, 'temp'), dir = path.join(parent, ref);
    fs.mkdirSync(parent, { recursive: true });
    if (fs.lstatSync(parent).isSymbolicLink()) throw Error('临时会话目录不能是链接');
    fs.mkdirSync(dir, { mode: 0o700 });
    return dir;
  }
  return { _conf, _saveConf, workDir, _defaultCwd, _newSessionCwd };
}

function install({ app, ipcMain, session, sharedHistory, isRemote, identityOf, capabilityGrantsOf, _skillDirs, workDir, _saveConf, _conf }) {
  ipcMain.handle('conversation-local-skill-preview',
    require('../conversation/local-skill-preview.cjs').create({ app, identityOf }));

  /*
   * Probe policy and actual machine capability in the main process before opening a new
   * conversation; keep executable discovery and device identity out of the renderer.
   */
  ipcMain.handle('conversation-capabilities', async (event, options) => {
    try {
      const localPi = options?.adapterId === 'pi' && options?.executionLocation !== 'cloud';
      const identity = await _withTimeout(identityOf(app), CAPABILITY_WARMUP_TIMEOUT_MS,
        'identity lookup timed out');
      // Capability refreshes also arrive during logout, before the renderer reloads.
      // Validate the account before starting any account-dependent runtime warmup.
      require('../platform-connections/runtime.cjs').scope(identity);
      // Session open validates its own SDK, resources and model. Start warming them
      // now, but let the composer journal its message as soon as policy is known.
      if (localPi) {
        if (session.prewarm) void Promise.resolve(session.prewarm(app, identity, String(options.modelName || ''), String(options.modelProviderId || ''))).catch(() => {});
        else if (session.loadSdk) void Promise.resolve(session.loadSdk(app)).catch(() => {});
        if (session.prewarmResources) void Promise.resolve(session.prewarmResources(app, { cwd: workDir(app) })).catch(() => {});
      } else if (options?.modelName && (!options.executionLocation || options.executionLocation === 'local')) {
        // Selecting a non-default model changes the config cache key used by Runner open().
        const spec = require('../agent-runtime/runtime-catalog').runtime(options.adapterId);
        const name = String(options.modelName).trim();
        if (spec?.transport === 'runner' && spec.modelMode === 'managed' &&
            !name.startsWith(require('../../core/model-choice').VENDOR_PREFIX)) {
          void require('./model-config').fetchModel(identity, name, undefined, undefined, false, spec.id,
            { app, allowLocal: true, providerId: String(options.modelProviderId || '') }).catch(() => {});
        }
      }
      const skillDirs = typeof _skillDirs === 'function' ? _skillDirs(app) : [];
      const viewPromise = capabilities.inspect({
        app, identity, skillDirs,
        deviceGrants: capabilityGrantsOf ? capabilityGrantsOf(app) : [],
        forcePolicy: Boolean(options && options.force),
      });
      const view = await _withTimeout(viewPromise, CAPABILITY_TIMEOUT_MS, 'capability discovery timed out');
      return {
        ok: true, policyOk: view.policyOk, policyReason: view.policyReason,
        items: view.items, skills: view.skillCatalog || view.businessSkills || [],
      };
    } catch (error) {
      return { ok: false, items: [], reason: String((error && error.message) || error) };
    }
  });

  /* Inspect, change, or open the workspace directory. */
  ipcMain.handle('pi-session-workdir', () => {
    const dir = workDir(app);
    return { ok: true, dir, name: path.basename(dir), configured: !!_conf().workDir };
  });
  function selectWorkdir(dir, persist) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) return { ok: false, reason: '所选工作位置不是文件夹' };
    try {
      if (!fs.statSync(dir).isDirectory()) return { ok: false, reason: '所选工作位置不是文件夹' };
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
      if (process.platform === 'win32') {
        // accessSync overlooks NTFS ACLs. Exercise the operations required to create a workspace.
        fs.opendirSync(dir).closeSync();
        const probe = fs.mkdtempSync(path.join(dir, '.soduwork-check-'));
        fs.rmdirSync(probe);
      }
    } catch {
      return { ok: false, reason: '工作目录不可用，请选择可读写的文件夹' };
    }
    if (persist) {
      _saveConf({ workDir: dir });
      if (_conf().workDir !== dir) return { ok: false, reason: '无法保存工作目录，请重试' };
    }
    return { ok: true, dir, name: path.basename(dir) };
  }
  ipcMain.handle('pi-session-save-workdir', async (_event, dir, options) => {
    if (options?.onlyIfUnset && _conf().workDir) return { ok: true, dir: workDir(app) };
    return selectWorkdir(dir, true);
  });
  ipcMain.handle('pi-session-pick-workdir', async (event, options = {}) => {
    const { dialog, BrowserWindow } = require('electron');
    const win = BrowserWindow.fromWebContents(event.sender);
    const requested = typeof options?.defaultPath === 'string' ? options.defaultPath.trim() : '';
    const r = await dialog.showOpenDialog(win, require("../native-locale.cjs").dialogOptions({
      title: '选一个文件夹，AI 就在这儿干活',
      defaultPath: path.isAbsolute(requested) ? requested : workDir(app),
      properties: ['openDirectory', 'createDirectory'],
    }));
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    return selectWorkdir(r.filePaths[0], options?.persist !== false);
  });
  ipcMain.handle('pi-session-pick-cwd', async (event, options = {}) => {
    const { dialog, BrowserWindow } = require('electron');
    const win = BrowserWindow.fromWebContents(event.sender);
    /* Start from the caller's previous choice (current session folder or the last
       hand-picked workspace) so changing the workspace does not jump back to the root. */
    const requested = typeof options?.defaultPath === 'string' ? options.defaultPath.trim() : '';
    const result = await dialog.showOpenDialog(win, require("../native-locale.cjs").dialogOptions({
      title: '选择本次会话直接使用的文件夹',
      defaultPath: path.isAbsolute(requested) ? requested : workDir(app),
      properties: ['openDirectory', 'createDirectory'],
    }));
    if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
    const dir = result.filePaths[0];
    return { ok: true, dir, name: path.basename(dir) };
  });

  ipcMain.handle('pi-session-open-workdir', async () => {
    const err = await shell.openPath(workDir(app));
    return err ? { ok: false, reason: err } : { ok: true };
  });

  ipcMain.handle('pi-session-open-session-workdir', require('./open-session-workdir.cjs').create({ app, session, sharedHistory, shell, isRemote }));

  /* Remove write and execution tools in read-only mode using the SDK tool allowlist. */
  ipcMain.handle('pi-session-mode', (event, mode) => {
    if (mode === 'readonly' || mode === 'full') _saveConf({ mode });
    return { ok: true, mode: _conf().mode || 'full' };
  });

  ipcMain.handle('pi-session-probe', async (event, adapterId) => {
    try { return await session.probe(app, adapterId || 'pi'); }
    catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }
  });

  ipcMain.handle('pi-session-runtimes', async (_event, options) => {
    try {
      if (options?.catalogOnly === true) return { ok: true, runtimes: session.runtimes(),
        cacheVerifiedModel: require('node:process').env.SODUWORK_DISABLE_MODEL_CATALOG_CACHE !== '1' };
      if (typeof session.availableRuntimes === 'function') return await session.availableRuntimes(app, options || {});
      const catalog = session.runtimes();
      return { ok: true, runtimes: catalog,
        availableRuntimes: catalog.filter(row => row && row.id === 'pi'),
        missing: catalog.filter(row => row && row.id !== 'pi') };
    }
    catch (e) { return { ok: false, reason: String((e && e.message) || e), runtimes: [] }; }
  });
  const desktopHistory = sharedHistory?.store?.localHistoryWindow &&
    require('../conversation/desktop-history-reader.cjs').create({ app, session, store: sharedHistory.store });
  if (desktopHistory) {
    ipcMain.handle('pi-session-read-local', desktopHistory.request);
    ipcMain.handle('pi-session-prefetch-local', desktopHistory.prefetch);
  }

  /* Conversation history for sidebar navigation. */
  ipcMain.handle('pi-session-history', async (event, options) => {
    try {
      const access = require('../conversation/history-access');
      const local = options?.source === 'local';
      const account = options?.source === 'account';
      const { isTrusted } = require('../access-control/preferences');
      const desktop = isTrusted(event);
      if (local && !desktop) throw Error('本机历史只能从 SoduWork 桌面窗口读取');
      if (local && desktopHistory && options.deviceHistory === true) return await desktopHistory.list(event, options);
      const profile = app.getPath('userData');
      const captured = access.actor(app);
      const checkIdentity = desktop && local ? () => access.assertLocalCurrent(app, captured) :
        () => access.assertCurrent(app, captured);
      const anonymous = desktop && local && options.viewer?.user === '';
      if (!anonymous && (local || account) && options.viewer !== undefined) access.assertHistoryViewer(captured, options.viewer);
      checkIdentity();
      const result = await session.history(app, local || account ? options : undefined);
      if (local) {
        if (app.getPath('userData') !== profile) throw Error('Local history workspace changed');
      }
      checkIdentity();
      if (!anonymous && desktop && (local || account) && options.viewer !== undefined) access.assertHistoryViewer(captured, options.viewer);
      const recipient = anonymous ? access.signedOutActor : captured;
      const identity = anonymous ? null : require('../conversation/requirement-context').cachedIdentity(app);
      if (desktop && !isTrusted(event)) throw Error('页面已变化，请重新读取会话');
      const rows = require('../conversation/work-conversation-cards').visibleHistory(app, result.chats || [], identity, desktop && !account, recipient);
      // Device tombstones also carry native aliases. Only desktop navigation
      // consumes them; other clients keep their account lifecycle receipts.
      const lifecycle = !desktop && result.lifecycle ? result.lifecycle.filter(row => !row.localReplica) : result.lifecycle;
      const present = values => desktop && !account
        ? require('../conversation/requirement-partitions.cjs').visibleRows(app, values, recipient) : values;
      const chats = rows.map(row => conversationTitles.decorate(app, require('../conversation/requirement-context').decorate(app, row, identity)));
      return { ...result, ...(lifecycle ? { lifecycle: present(lifecycle) } : {}), chats: present(chats),
        ...(result.localCatalog?.items ? {localCatalog: { ...result.localCatalog, items: present(result.localCatalog.items) }} : {}) };
    }
    catch (e) { return { ok: false, reason: String((e && e.message) || e), chats: [],
      ...(e?.code === 'LOCAL_HISTORY_WORKSPACE_CHANGED' ? { code: e.code } : {}) }; }
  });

}
function entryContextPrompts(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 4).map((item) => String(item || '').trim().slice(0, 16000)).filter(Boolean);
}
module.exports = { install, entryContextPrompts, awaitOpen, createConfiguration };
