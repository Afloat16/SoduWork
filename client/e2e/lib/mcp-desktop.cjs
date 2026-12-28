'use strict';

// Exercise the production preload, account checks, local vault and private Runner.
// Keep only the keyring in memory so the test never prompts for a system key.
const { app, BrowserWindow, ipcMain } = require('electron');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const local = require('../../main/personal-connectors/index.cjs');

async function desktop(base, tokens, width = 1440, height = 1000) {
  const keys = new Map();
  const identity = who => ({ clientId: 'device-' + who, session: tokens[who], hub: base });
  const actor = identity('alice');
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString(value) { const id = randomUUID(); keys.set(id, value); return Buffer.from(id); },
    decryptString: id => keys.get(id.toString()),
  };
  const runtime = require('../../main/runner-runtime');
  const spec = runtime.connectorRuntime(app);
  const python = process.env.SODUWORK_TEST_PYTHON || process.env.PYTHON_BIN;
  if (python) runtime.connectorRuntime = () => ({ ...spec, bin: python });
  ipcMain.handle('hub-connection-info', () => ({ hub: base, internalTest: true }));
  ipcMain.handle('device-auth-migrate-legacy', () => ({ ok: true }));
  ipcMain.handle('runner-configure', () => ({ ok: true }));
  ipcMain.handle('conversation-capabilities', () => ({}));
  ipcMain.handle('personal-plugin-list', () => ({ ok: true, plugins: [] }));
  ipcMain.on('work-preview-suppress', event => { event.returnValue = true; });
  ipcMain.handle('app-version', () => app.getVersion());
  ipcMain.handle('sys-info', () => ({ platform: 'test' }));
  ipcMain.handle('device-auth-bootstrap', () => ({ ...actor, ok: true, stored: true, user: { id: 'alice' }, expiresIn: 1800 }));
  const service = local.install({ app, ipcMain, safeStorage, identityOf: async () => actor });
  const win = new BrowserWindow({ show: false, width, height, webPreferences: {
    preload: path.resolve(__dirname, '../../preload.js'), contextIsolation: true, sandbox: true,
    nodeIntegration: false, backgroundThrottling: false, offscreen: true,
  } });
  require('../../main/personal-skill-ipc.cjs').install({ app, ipcMain, identityOf: () => actor,
    trusted: event => event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame });
  const requests = [], failed = [];
  const { session } = win.webContents;
  session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, cb) => {
    const url = new URL(details.url);
    requests.push({ path: url.pathname, method: details.method });
    cb({ cancel: url.origin !== base });
  });
  session.webRequest.onCompleted(details => {
    if (details.statusCode >= 400) failed.push({ path: new URL(details.url).pathname, status: details.statusCode });
  });
  await win.loadFile(path.resolve(__dirname, '../fixtures/mcp-management.html'));
  await win.webContents.executeJavaScript('SoduWorkAPI.registerClient().then(() => true)');
  return { win, service, identity, actor, requests, failed };
}

module.exports = { desktop };
