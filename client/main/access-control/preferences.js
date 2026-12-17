'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');
const MODES = new Set(['standard', 'readonly', 'full']);
const CHANNEL = 'access-preferences-changed';
const file = app => path.join(app.getPath('userData'), 'access-preferences.json');
const pages = new Set(['desk.html', 'index.html'].map(name => pathToFileURL(path.join(__dirname, '../..', name)).pathname));
function isTrusted(event) {
  try {
    const sender = event?.sender, url = new URL(sender.getURL());
    return !sender.isDestroyed() && Boolean(sender.mainFrame) && event.senderFrame === sender.mainFrame &&
      url.protocol === 'file:' && pages.has(url.pathname);
  } catch { return false; }
}

function snapshot(app, unreadableMode = 'standard') {
  try {
    const value = JSON.parse(fs.readFileSync(file(app), 'utf8'));
    if (![1, 2].includes(value.schema) || !MODES.has(value.mode) || !Number.isSafeInteger(value.revision) || value.revision < 0) throw Error('invalid');
    // Schema 1 used the same receipt for a single draft and the device default.
    if (value.schema === 1 && value.mode === 'full' && value.fullConsentVersion === 1)
      return { mode: 'standard', revision: value.revision, needsDefaultConfirmation: true };
    return { mode: value.mode === 'full' && value.fullConsentVersion !== 1 ? 'standard' : value.mode, revision: value.revision };
  } catch (error) {
    return { mode: error.code === 'ENOENT' ? 'standard' : unreadableMode, revision: 0 };
  }
}
function save(app, mode, current) {
  const value = { schema: 2, mode, revision: current.revision + 1, fullConsentVersion: mode === 'full' ? 1 : 0 };
  const destination = file(app), temporary = destination + '.' + randomUUID() + '.tmp';
  try {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(temporary, destination);
  } finally { try { fs.unlinkSync(temporary); } catch {} }
  return { mode: value.mode, revision: value.revision };
}
function broadcast(BrowserWindow, value) {
  if (!BrowserWindow?.getAllWindows) return;
  for (const window of BrowserWindow.getAllWindows()) {
    try { if (!window.isDestroyed()) window.webContents.send(CHANNEL, value); } catch { /* A closing window will refresh when reopened. */ }
  }
}
function forNewChat(app, options, interactive) {
  const opts = options || {};
  // Locally created requirements start new sessions and use system defaults; existing sessions and automation retain their original grants.
  if (!interactive || opts.chatId || opts.automationId) return opts;
  if (opts.source === 'file-open') {
    // A file can reach the renderer before it loads the device preference.
    const readOnly = opts.mode === 'readonly' || opts.accessMode === 'readonly' || snapshot(app, 'readonly').mode === 'readonly';
    return { ...opts, mode: readOnly ? 'readonly' : 'full', accessMode: readOnly ? 'readonly' : 'standard' };
  }
  if (opts.accessMode) return opts;
  const support = require('../agent-runtime/runtime-catalog').runtime(opts.adapterId || 'pi')?.accessControl;
  if (!support) return opts;
  const mode = opts.mode === 'readonly' ? 'readonly' : snapshot(app).mode;
  // Preserve a readonly requirement through the native open check. Falling
  // back to a CLI's own permission prompts cannot guarantee readonly access.
  return mode === 'readonly' || (support.supported && support.modes.includes(mode))
    ? { ...opts, accessMode: mode } : opts;
}
function hasFullConsent(app, options) {
  // Validate trusted desktop origin before calling; backend dispatch cannot obtain full access through this path.
  return !options.chatId && !options.automationId && snapshot(app).mode === 'full';
}
function install({ app, ipcMain, BrowserWindow, confirmFullAccess = require('./full-access-consent').confirm }) {
  let changing = false;
  ipcMain.handle('access-preferences-get', event => isTrusted(event)
    ? { ok: true, ...snapshot(app) } : { ok: false, reason: '请在设置页面修改默认授权模式' });
  ipcMain.handle('access-preferences-set', async (event, input) => {
    if (!isTrusted(event)) return { ok: false, reason: '请在设置页面修改默认授权模式' };
    if (changing) return { ok: false, reason: '正在确认权限，请稍候' };
    if (!MODES.has(input?.mode)) return { ok: false, reason: '请选择有效的授权模式' };
    changing = true;
    try {
      const before = snapshot(app);
      if (input.revision !== before.revision) return { ok: false, reason: '权限状态已变化，请重新选择', ...before };
      if (input.mode === before.mode && !before.needsDefaultConfirmation) return { ok: true, ...before };
      if (input.mode === 'full') {
        const allowed = await confirmFullAccess(BrowserWindow.fromWebContents(event.sender), { scope: 'default', ...(input.anchor ? { source: event.sender, anchor: input.anchor } : {}) });
        if (allowed !== true) return { ok: false, cancelled: true, ...before };
      }
      if (!isTrusted(event) || snapshot(app).revision !== before.revision) return { ok: false, reason: '权限状态已变化，请重新选择' };
      const result = { ok: true, ...save(app, input.mode, before) };
      broadcast(BrowserWindow, result);
      return result;
    } catch { return { ok: false, reason: '默认授权模式未保存，请重试' }; }
    finally { changing = false; }
  });
}
module.exports = { snapshot, forNewChat, hasFullConsent, isTrusted, install };
