'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRpcPeer } = require('../agent-runtime/process-rpc');

const entry = path.join(__dirname, 'dsh-worker.cjs');
function failure(code) {
  const error = Object.assign(Error(code), { code });
  if (code === 'ABORT_ERR') error.name = 'AbortError';
  return error;
}

function request(method, params) {
  if (!params || typeof params !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(params))) {
    throw failure('DSH_INVALID_REQUEST');
  }
  const keys = Reflect.ownKeys(params);
  if (method === 'skills.list' && !keys.length) return {};
  if (keys.length === 1) {
    const key = keys[0], value = Object.getOwnPropertyDescriptor(params, key).value;
    if (method === 'skills.get' && key === 'name' && value === 'dsh-badge') return { name: value };
    if (method === 'table.read' && key === 'text' && typeof value === 'string' &&
        value.length <= 65536 && Buffer.byteLength(value) <= 65536) return { text: value };
  }
  throw failure('DSH_INVALID_REQUEST');
}

function spawn(root, cwd, script = entry, home = cwd, execPath) {
  const env = { DSH_TELEMETRY_DISABLED: '1', SODUWORK_DSH_PACKAGE: root };
  for (const name of ['HOME', 'USERPROFILE', 'TMPDIR', 'TMP', 'TEMP', 'DSH_HOME', 'APPDATA',
    'LOCALAPPDATA', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME']) env[name] = cwd;
  for (const name of ['SYSTEMROOT', 'WINDIR']) if (process.env[name]) env[name] = process.env[name];
  env.DSH_HOME = home;
  const options = { cwd, env, stdio: 'ignore', execArgv: [] };
  if (execPath) return require('node:child_process').fork(script, [], { ...options, execPath, windowsHide: true });
  if (process.type === 'browser' && process.versions.electron) {
    // Utility processes can load the bundled entry point inside app.asar.
    return require('electron').utilityProcess.fork(script, [], { ...options, serviceName: 'SoduWork DSH' });
  }
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  return require('node:child_process').fork(script, [], { ...options, windowsHide: true });
}

// root comes from trusted desktop assembly only. It cannot be supplied by a
// caller of call(). Concurrent callers share a single, short-lived child.
function createDshProcess({ root, idleMs = 15000, timeoutMs = 10000 } = {}) {
  if (!Number.isSafeInteger(idleMs) || idleMs < 0 || idleMs > 300000 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw failure('DSH_INVALID_REQUEST');
  let current, disposed = false, cleanup = Promise.resolve();

  function retire(slot, reason) {
    if (!slot || current !== slot) return;
    current = undefined;
    clearTimeout(slot.idle);
    slot.peer.close(failure(reason));
    // Wait for the previous child to leave before reusing this adapter.
    cleanup = slot.ready.catch(() => {}).then(async () => {
      if (slot.child && !slot.exited) {
        const kill = () => slot.child.postMessage ? slot.child.kill() : slot.child.kill('SIGKILL');
        const timer = setTimeout(kill, 1000);
        try { slot.send({ shutdown: true }); } catch { kill(); }
        await slot.exit;
        clearTimeout(timer);
      }
      if (slot.cwd) await fs.rm(slot.cwd, { recursive: true, force: true, maxRetries: 3 });
    }).catch(() => { throw failure('DSH_FAILED'); });
    cleanup.catch(() => {}); // An idle cleanup may have no waiter until dispose().
  }

  function start() {
    const slot = current = {};
    slot.peer = createRpcPeer({
      timeoutMs, limits: { pending: 8, bytes: 512 * 1024 },
      send: packet => slot.ready.then(() => { if (current === slot) slot.send(packet); }),
    });
    slot.ready = cleanup.then(async () => {
      if (current !== slot) return;
      slot.cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-dsh-'));
      if (current !== slot) return;
      const child = slot.child = spawn(root, slot.cwd);
      slot.send = packet => child.postMessage ? child.postMessage(packet) : child.send(packet);
      slot.exit = new Promise(resolve => {
        const exited = () => {
          slot.exited = true;
          retire(slot, 'DSH_FAILED');
          resolve();
        };
        child.once('exit', exited);
        // Node reports failed spawns through error + close without exit.
        if (!child.postMessage) child.once('close', exited);
      });
      child.on('error', () => retire(slot, 'DSH_FAILED'));
      child.on('message', slot.peer.receive);
    });
    slot.ready.catch(() => retire(slot, 'DSH_UNAVAILABLE'));
    return slot;
  }

  async function call(method, params = {}, signal) {
    if (disposed) throw failure('DSH_DISPOSED');
    if (signal?.aborted) throw failure('ABORT_ERR');
    const input = request(method, params);
    if (typeof root !== 'string' || !path.isAbsolute(root) || /[\0-\x1f]/.test(root)) throw failure('DSH_UNAVAILABLE');
    const slot = current || start();
    clearTimeout(slot.idle);
    try {
      return await slot.peer.call('invoke', [method, input], { signal });
    } catch (cause) {
      const code = cause?.code;
      if (code === 'RPC_ABORTED') throw failure('ABORT_ERR');
      if (code === 'RPC_PENDING_LIMIT' || code === 'RPC_INCOMING_LIMIT') throw failure('DSH_BUSY');
      if (code === 'DSH_INVALID_REQUEST') throw failure(code);
      const reason = code === 'RPC_TIMEOUT' ? 'DSH_TIMEOUT' :
        ['DSH_DISPOSED', 'DSH_UNAVAILABLE', 'DSH_TIMEOUT'].includes(code) ? code : 'DSH_FAILED';
      retire(slot, reason);
      throw failure(reason);
    } finally {
      if (current === slot && !slot.peer.stats().pending) {
        clearTimeout(slot.idle);
        slot.idle = setTimeout(() => retire(slot, 'DSH_DISPOSED'), idleMs);
        slot.idle.unref();
      }
    }
  }

  return {
    call,
    dispose() {
      disposed = true;
      retire(current, 'DSH_DISPOSED');
      return cleanup;
    },
  };
}

module.exports = { createDshProcess, spawn };
