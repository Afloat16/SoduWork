'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createRpcPeer } = require('../agent-runtime/process-rpc');
const { spawn } = require('./dsh-process.cjs');

// Profile boot includes native addons targeting Node, not Electron's V8
// fingerprint. Use a standalone executable and unpack only its three files.
async function nativeNode() {
  if (!process.versions.electron) return process.execPath;
  const win = process.platform === 'win32';
  const candidates = win ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs/node.exe')]
    : ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'];
  if (process.resourcesPath) candidates.unshift(path.join(process.resourcesPath, 'node', win ? 'node.exe' : 'bin/node'));
  for (const file of candidates) {
    if ((await fs.stat(file).catch(() => null))?.isFile()) return file;
  }
  throw Object.assign(Error('DSH requires Node.js'), { code: 'DSH_PNPM_MISSING' });
}

async function createChild({ root, home, onExit, native = false }) {
  const cwd = path.join(home, 'runtime');
  await fs.mkdir(cwd, { recursive: true, mode: 0o700 });
  const script = path.join(__dirname, 'dsh-market-worker.cjs');
  const child = native
    ? spawn(root, cwd, script.replace(/\.asar([\\/])/, '.asar.unpacked$1'), home, await nativeNode())
    : spawn(root, cwd, script, home);
  const send = packet => child.postMessage ? child.postMessage(packet) : child.send(packet);
  const peer = createRpcPeer({ send, limits: { pending: 8, bytes: 2 * 1024 * 1024 } });
  let exited = false, stopped = false;
  const exit = new Promise(resolve => {
    function done() {
      if (exited) return;
      exited = true;
      peer.close();
      resolve();
      onExit();
    }
    child.once('exit', done);
    if (!child.postMessage) child.once('close', done);
  });
  child.on('message', peer.receive);
  child.on('error', () => peer.close());
  function close() {
    if (!stopped && !exited) {
      stopped = true;
      peer.close();
      const kill = () => child.postMessage ? child.kill() : child.kill('SIGKILL');
      const timer = setTimeout(kill, 2500);
      exit.then(() => clearTimeout(timer));
      try { send({ shutdown: true }); } catch { kill(); }
    }
    return exit;
  }
  return {
    close,
    async call(action, options = {}, signal) {
      const timeoutMs = ['refresh', 'install', 'remove'].includes(action) ? 240000 : 45000;
      try { return await peer.call('request', [action, options], { signal, timeoutMs }); }
      catch (error) {
        if (error?.code === 'RPC_TIMEOUT' || error?.code === 'RPC_CLOSED') await close();
        throw error;
      }
    },
  };
}
module.exports = { createChild };
