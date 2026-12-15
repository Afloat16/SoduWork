'use strict';

// Exercise the production main.js predicate and renderer key against an actual
// synthetic device-auth session. No private credentials or live Hub are read.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { create } = require('./notice-router.cjs');
const { createSafeStorage } = require('../tests/helpers/device-safe-storage-fixture.cjs');

test('production source frame and actual renderer account key pass the main ownership predicate', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-notice-boundary-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { isPackaged: false, getPath: () => root };
  const authPath = require.resolve('./device-auth');
  delete require.cache[authPath];
  const deviceAuth = require(authPath), handlers = new Map(), hub = 'http://127.0.0.1:18989';
  require('./hub-endpoint.cjs').initialize(app, {});
  deviceAuth.install({ app, ipcMain: { handle: (name, callback) => handlers.set(name, callback) }, safeStorage: createSafeStorage() });
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(url, hub + '/api/v1/clients/enroll');
    const cid = JSON.parse(options.body).device, now = Math.floor(Date.now() / 1000);
    const session = Buffer.from(JSON.stringify({ typ: 'device', uid: 'synthetic-notification-owner', cid,
      iat: now, exp: now + 600 })).toString('base64url') + '.' + 'a'.repeat(64);
    return { ok: true, status: 200, text: async () => JSON.stringify({ authState: 'active', activationRequired: false,
      session, expiresIn: 600, user: { id: 'synthetic-notification-owner' } }) };
  });
  const enrolled = await handlers.get('device-auth-bootstrap')({}, { hub });
  assert.equal(enrolled.ok, true);
  assert.match(deviceAuth.localOwner(app), /^[a-f0-9]{32}$/);

  const values = new Map();
  const window = { dispatchEvent() {}, __SODUWORK_TEST_HUB_CONFIG__: { allowSwitch: true },
    soduWorkAPI: { runtimeForm: () => 'local-code', getHubConnection: async () => ({ hub, editable: true }),
      deviceAuthBootstrap: async () => enrolled, getAppVersion: async () => 'fixture',
      getSysInfo: async () => ({ platform: 'synthetic', hostname: 'fixture', username: 'fixture' }),
      configureRunner: async () => ({ ok: true }) } };
  const context = { window, URL, URLSearchParams, AbortController, setTimeout, clearTimeout, console,
    User: { id: 'unused-legacy-id' }, CustomEvent: class {},
    localStorage: { getItem: key => values.get(key) || '', setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) },
    fetch: async () => { throw Error('renderer must not contact a network'); } };
  vm.runInNewContext(require('../tests/renderer-source.cjs').readFileSync(path.resolve(__dirname, '../api.js'), 'utf8'), context);
  await window.SoduWorkAPI.registerClient();
  const scope = window.SoduWorkAPI.taskStorageKey('notices');
  assert.equal(window.SoduWorkAPI.clientAuthSnapshot().state, 'active');
  const source = fs.readFileSync(path.resolve(__dirname, '../main.js'), 'utf8');
  const callback = source.match(/scopeMatches:\s*(\(scope\)\s*=>\s*\{[\s\S]*?\n  \}),/);
  assert.ok(callback, 'exercise the exact production ownership predicate instead of a duplicated implementation');
  const scopeMatches = vm.runInNewContext('(' + callback[1] + ')', { _deviceAuth: deviceAuth, app, crypto });
  assert.equal(scopeMatches(scope), true);
  const calls = [];
  function makeWindow(page) {
    const frame = {}, webContents = { mainFrame: frame, isDestroyed: () => false,
      getURL: () => pathToFileURL(path.resolve(__dirname, '..', page)).href + '?panel=workspace',
      executeJavaScript: async script => { calls.push(script); return true; } };
    return { webContents, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false };
  }
  const overlay = makeWindow('index.html'), workspace = makeWindow('desk.html');
  const router = create({ getOverlay: () => overlay, getWorkWindows: () => [workspace],
    petEnabled: () => false, scopeMatches });
  const event = { sender: workspace.webContents, senderFrame: workspace.webContents.mainFrame };
  assert.equal(await router.present(event, { kind: 'business', scope, text: 'Synthetic accepted delivery', eventId: 'delivery-1' }), true);
  assert.equal(calls.length, 1);
  const segments = scope.split('@');
  for (const [index, value] of [[1, 'https://other.invalid'], [2, 'different-device'], [3, 'different-account']]) {
    const changed = segments.slice(); changed[index] = encodeURIComponent(value);
    assert.equal(scopeMatches(changed.join('@')), false);
  }
});
