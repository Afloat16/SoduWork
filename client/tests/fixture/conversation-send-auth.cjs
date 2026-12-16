'use strict';

// Production identity, owner persistence, IPC send, and runtime adapters. Only
// Electron windows, Hub responses, Runner RPC, and the Pi inference engine are
// isolated fixtures; this does not claim paid-model or installed-CLI coverage.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const memory = require('../../main/conversation/session-memory');
const catalog = require('../../main/agent-runtime/runtime-catalog');
const { createPiSessionBridge } = require('../../main/agent-runtime/pi-session-bridge');
const { createRunnerRuntimeAdapter, _uuidV5 } = require('../../main/agent-runtime/runner-adapter');
const { createSafeStorage } = require('../helpers/device-safe-storage-fixture.cjs');

function loadIpc(bridge, cloudBoundary) {
  const file = require.resolve('../../main/pi-session/ipc');
  const nativeRequire = createRequire(file);
  const module = { exports: {} };
  const requireFixture = name => {
    if (name === '../agent-runtime/pi-session-bridge') return bridge;
    if (name === 'electron') return { shell: {}, dialog: {} };
    const dependency = nativeRequire(name);
    if (cloudBoundary && name === '../conversation/cloud-handoff-ipc')
      return { install: options => Object.assign(dependency.install(options), cloudBoundary) };
    return dependency;
  };
  vm.runInThisContext('(function(require,module,exports,__filename,__dirname){\n' +
    fs.readFileSync(file, 'utf8') + '\n})', { filename: file })(
    requireFixture, module, module.exports, file, path.dirname(file));
  return module.exports;
}

function newAuth() {
  const file = require.resolve('../../main/device-auth');
  delete require.cache[file];
  return require(file);
}

async function fixture(t, spec, legacySendIdentity = false, confirmFullAccess, historyFixture, cloudBoundary) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-send-auth-'));
  const app = new EventEmitter();
  app.getPath = () => root;
  app.getVersion = () => '1.12.51-test';
  const handlers = new Map(), listeners = new Map(), frames = [];
  const ipcMain = { handle: (name, callback) => handlers.set(name, callback),
    on: (name, callback) => listeners.set(name, callback) };
  const mainFrame = {}, sender = { id: 1, mainFrame, isDestroyed: () => false,
    getURL: () => require('node:url').pathToFileURL(path.resolve(__dirname, '../../desk.html')).href,
    send: (channel, data) => frames.push({ channel, data }) };
  const window = new EventEmitter();
  window.webContents = sender; window.isDestroyed = () => false;
  const event = { sender, senderFrame: mainFrame };
  const BrowserWindow = { getAllWindows: () => [window], fromWebContents: contents => contents === sender ? window : null };
  const safeStorage = createSafeStorage();
  let auth = newAuth(), uid = 'fixture-account-a', enrollmentCount = 0, loggedOut = false;
  let failure = '', now = Date.now();
  const originalNow = Date.now, originalFetch = global.fetch;
  let bridge, installed;
  t.after(async () => {
    try {
      app.emit('before-quit');
      await installed?.dispose();
      await bridge?.dispose();
      await new Promise(resolve => setImmediate(resolve));
    } finally {
      global.fetch = originalFetch;
      Date.now = originalNow;
      assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
      assert.ok(path.basename(root).startsWith('soduwork-send-auth-'));
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  Date.now = () => now;
  function authResponse(body, account = uid) {
    const issued = Math.floor(Date.now() / 1000);
    const claims = { typ: 'device', uid: account, cid: body.device, iat: issued, exp: issued + 1800 };
    const session = Buffer.from(JSON.stringify(claims)).toString('base64url') + '.' + '0'.repeat(64);
    return { ok: true, status: 200, text: async () => JSON.stringify({
      authState: 'active', activationRequired: false, session, expiresIn: 1800, user: { id: account },
    }) };
  }
  global.fetch = async (url, options = {}) => {
    if (String(url).endsWith('/api/v1/clients/enroll')) {
      enrollmentCount++;
      await new Promise(resolve => setImmediate(resolve));
      if (failure instanceof Error) throw failure;
      if (failure) return { ok: false, status: 503,
        text: async () => JSON.stringify({ detail: failure }) };
      if (loggedOut) return { ok: true, status: 200, text: async () => JSON.stringify({
        authState: 'pending', activationRequired: true,
      }) };
      return authResponse(JSON.parse(options.body));
    }
    if (String(url).endsWith('/api/v1/client-auth/logout')) {
      loggedOut = true;
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    }
    if (String(url).endsWith('/api/v1/client-auth/login')) {
      const body = JSON.parse(options.body);
      uid = body.account;
      loggedOut = false;
      return authResponse(body);
    }
    // A real optional usage reporter may flush fixture completion counters.
    if (String(url).endsWith('/api/v1/usage/events')) return {
      ok: true, status: 200, text: async () => '{"ok":true}',
    };
    throw Error('Unexpected network request in isolated authentication fixture');
  };
  const installAuth = () => auth.install({ app, ipcMain, safeStorage });
  installAuth();
  const enrollment = await auth.enroll(app, { hub: 'http://127.0.0.1:9' });
  assert.equal(enrollment.ok, true);
  const identityOf = (...args) => auth.authenticatedIdentity(...args);
  const model = { id: 'fixture-model', key: 'fixture-only', baseUrl: 'http://model.invalid' };
  const turns = [], piHistory = new Map(), runnerHistory = new Map(), runnerInventory = new Map(), nativeHandles = new Map(), controls = [];
  let openedNumber = 0;
  const piWorkspaces = new Map(), runnerDispatches = [], piSubmissions = [];

  const engine = {
    isArchived: require('../../main/pi-session/session').isArchived,
    probe: () => ({ ok: true }),
    async historyEntry(_app, id) {
      return piHistory.has(id) ? { ok: true, entry: { id, path: id, cwd: piWorkspaces.get(id), adapterId: 'pi' } }
        : { ok: false, notFound: true };
    },
    async open(options) {
      const sessionId = options.resumePath || 'fixture-pi-' + (++openedNumber);
      const messages = piHistory.get(sessionId) || [];
      piHistory.set(sessionId, messages);
      piWorkspaces.set(sessionId, options.cwd);
      const listeners = new Set();
      const handle = {
        adapterId: 'pi', displayName: 'Pi',
        ref: options.ref, sessionId, cwd: options.cwd, ui: {},
        on: callback => { listeners.add(callback); return () => listeners.delete(callback); },
        status: () => 'idle', inFlight: () => false,
        snapshot: () => ({ status: 'idle', messages: messages.slice(), tools: [], accessPolicy: options.accessPolicy }),
        historyRow: () => ({ id: sessionId, adapterId: 'pi', cwd: options.cwd }),
        cancel() { controls.push('cancel'); },
        cancelQueued() { controls.push('cancelQueued'); return { ok: true }; },
        updateQueue() { controls.push('updateQueue'); return { ok: true }; },
        submit(text, files, options) {
          piSubmissions.push({text, files, options});
          turns.push({ adapter: 'pi', text });
          messages.push({ role: 'user', text });
          listeners.forEach(fn => fn({ kind: 'turn-dequeued' }));
          messages.push({ role: 'assistant', text: 'Fixture reply: ' + text, done: true });
          listeners.forEach(fn => fn({ kind: 'turn-finished' }));
          return { accepted: true, completion: Promise.resolve({ ok: true }) };
        },
        async close() {
          const dispose = handle.ui.memorySubscription;
          delete handle.ui.memorySubscription;
          if (dispose) await dispose();
          listeners.clear();
        },
      };
      nativeHandles.set(handle.ref, { handle, emit: kind => listeners.forEach(fn => fn({ kind }, handle.snapshot())) });
      return { ok: true, session: handle };
    },
  };
  const runtime = { async rpc(op, input) {
    if (op === 'runtime.models') return { ok: true, data: { ok: true, catalogAvailable: true, models: [{ id: 'account-model' }] } };
    if (op === 'runtime.detect') return require('./runner-access.cjs').runnerDetected(input.key, fixtureCatalog);
    if (op === 'job.dispatch') {
      runnerDispatches.push(input);
      const ref = _uuidV5('9af442c8-cd1d-4b91-a668-22da2b2635bf', 'chat:' + input.task.id + ':' + input.cli);
      turns.push({ adapter: input.cli, text: input.ctx.conversationUserText });
      runnerHistory.set(ref, [{ seq: 1, kind: 'say', text: 'Fixture first reply' }]);
      runnerInventory.set(ref, { ref, cli: input.cli, taskId: input.task.id, workDir: root,
        state: 'done', started: Date.now() / 1000 });
      return { ok: true, data: { ref } };
    }
    if (op === 'job.comment') {
      turns.push({ adapter: spec.id, text: input.text });
      const rows = runnerHistory.get(input.ref) || [];
      rows.push({ seq: rows.length + 1, kind: 'say', text: 'Fixture reply: ' + input.text });
      runnerHistory.set(input.ref, rows);
      return { ok: true, data: { ok: true } };
    }
    if (op === 'job.session') {
      const items = runnerHistory.get(input.ref) || [];
      return { ok: true, data: { status: 'done', round: items.length, items } };
    }
    if (op === 'job.stop') return { ok: true, data: { ok: true } };
    if (op === 'runtime.sessions') return { ok: true, data: { runs: [...runnerInventory.values()] } };
    throw Error('Unexpected isolated RPC: ' + op);
  } };
  // A cold upgrade may start with only a Runner journal from a retired Agent.
  const fixtureCatalog = historyFixture?.catalog || catalog;
  const runnerRuntime = historyFixture ? historyFixture.runtime : runtime;
  bridge = createPiSessionBridge({ app, sessionModule: engine, catalog: fixtureCatalog,
    ...(historyFixture && { historyAdapters: ['claude', 'harness2'].map(adapterId =>
      require('../../main/agent-runtime/runner-history.cjs').createRunnerHistoryProvider({ app, adapterId, runnerRuntime })) }),
    runnerAdapters: fixtureCatalog.runtimes().filter(row => row.transport === 'runner').map(row => createRunnerRuntimeAdapter({
      app, runtimeSpec: row, runnerRuntime,
      modelConfig: { fetchModel: async (_identity, name) => name === 'denied-model'
        ? { ok: false, reason: 'Synthetic model admission refusal' }
        : { ok: true, model: { ...model, id: name || model.id, name: name || model.id } } },
    })),
  });
  let archiveLookup;
  const ipcBridge = { ...bridge, archivedConversation: (...args) => archiveLookup
    ? archiveLookup(...args) : bridge.archivedConversation(...args) };
  installed = loadIpc(ipcBridge, cloudBoundary).install({ app, ipcMain, BrowserWindow, identityOf,
    confirmFullAccess,
    // The explicit legacy shape is a negative control: the original production
    // callback returned a device key without the already-cached session.
    sendIdentityOf: legacySendIdentity ? (...args) => auth.identity(...args) : identityOf,
  });
  const memories = memory.install({ app, ipcMain: { handle() {} }, identityOf });
  async function open(resume) {
    const result = await installed.open({ adapterId: spec.id, cwd: root, capabilities: [],
      ...(resume ? { chatId: resume } : {}) });
    assert.equal(result.ok, true, result.reason);
    const handle = bridge.get(result.ref);
    assert.ok(handle);
    return handle;
  }
  async function send(handle, text, event = null, options = {}) {
    // Call the installed production IPC handler; there is no alternate test send path.
    const result = await handlers.get('pi-session-send')(event, handle.ref, text, [], options);
    if (result.ok) {
      // IPC deliberately returns before inference completes. Wait for the real
      // adapter's terminal snapshot before opening/closing the next fixture turn.
      for (let i = 0; i < 200 && handle.inFlight?.(); i++) await new Promise(r => setTimeout(r, 10));
      assert.equal(Boolean(handle.inFlight?.()), false, 'adapter must reach its terminal state');
      assert.equal(handle.snapshot().status, 'idle', 'adapter completion must succeed, not merely stop');
    }
    return result;
  }
  return { root, app, open, send, installed, bridge, ipcBridge, engine, turns, piSubmissions, runnerDispatches, memories, handlers,
    event, listeners, frames, controls, closeWindow: () => window.emit('closed'),
    emit: (handle, kind) => nativeHandles.get(handle.ref).emit(kind),
    openInstalled: options => handlers.get('pi-session-open')(event, { capabilities: [], ...options }),
    archiveLookup: lookup => { archiveLookup = lookup; },
    identity: () => auth.authenticatedIdentity(app), localIdentity: () => auth.identity(app),
    sessionReady: () => Boolean(auth.session(app)), enrollments: () => enrollmentCount,
    expire: () => { now += 3600 * 1000; },
    fail: reason => { failure = reason; },
    rebindOnRenewal: () => { uid = 'fixture-account-b'; },
    switchAccount: () => { uid = 'fixture-account-b'; auth.clearSession(app); },
    restartAuth: () => { auth = newAuth(); installAuth(); },
    selectHub: hub => auth.selectHub(app, hub),
    enrollHub: hub => auth.enroll(app, { hub }),
    sessionFor: hub => auth.session(app, hub),
    clear: () => auth.clearSession(app),
    logout: () => auth.logout(app),
    login: () => auth.login(app, { hub: auth.identity(app)?.hub || 'http://127.0.0.1:9',
      account: 'fixture-account-b', password: 'fixture-only' }),
  };
}

module.exports = { fixture };
