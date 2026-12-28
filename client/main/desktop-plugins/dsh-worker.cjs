'use strict';

// Only this child loads DSH's own Cordis. A trusted installation remains a
// prerequisite. Process separation is not a sandbox for arbitrary npm packages.
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createRpcPeer } = require('../agent-runtime/process-rpc');

const port = process.parentPort;
if (!port && typeof process.send !== 'function') throw Error('DSH worker needs a host');
const packageRoot = process.env.SODUWORK_DSH_PACKAGE;
delete process.env.SODUWORK_DSH_PACKAGE;
const error = code => Object.assign(Error(code), { code });

// Do not search NODE_PATH, the current workspace, parent installations or
// user profile overlays. Check the actual files before the first import.
function localFile(file) {
  if (path.relative(file, fs.realpathSync.native(file)) !== '' || !fs.statSync(file).isFile()) {
    throw error('DSH_UNAVAILABLE');
  }
  return file;
}
function manifest(dir, name) {
  const file = localFile(path.join(dir, 'package.json'));
  if (fs.statSync(file).size > 256 * 1024) throw error('DSH_UNAVAILABLE');
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (pkg.name !== name || typeof pkg.version !== 'string') throw error('DSH_UNAVAILABLE');
  return pkg;
}

async function load() {
  const root = fs.realpathSync.native(packageRoot);
  if (path.relative(packageRoot, root) !== '') throw error('DSH_UNAVAILABLE');
  const dsh = manifest(root, '@deepseek-ai/dsh');
  function entry(name) {
    const dir = path.join(root, 'node_modules', '@deepseek-ai', name);
    const pkg = manifest(dir, '@deepseek-ai/' + name);
    if (name === 'cordis' ? !/^4\./.test(pkg.version) : pkg.version !== dsh.version) {
      throw error('DSH_UNAVAILABLE');
    }
    if (name === 'dsh-skill-badge') {
      const asset = localFile(path.join(dir, 'assets', 'dsh-badge.md'));
      if (fs.statSync(asset).size > 65536) throw error('DSH_UNAVAILABLE');
    }
    return pathToFileURL(localFile(path.join(dir, 'lib', 'index.js'))).href;
  }
  const { Context } = await import(entry('cordis'));
  const ctx = new Context();
  let skills;
  async function installSkills() {
    const registry = entry('dsh-skill');
    const badge = entry('dsh-skill-badge');
    await ctx.plugin((await import(registry)).default);
    await ctx.plugin(await import(badge));
    return ctx.skills;
  }
  try {
    await ctx.plugin(require('./dsh-table.cjs'));
    return { ctx, skills: () => skills ||= installSkills() };
  } catch (cause) {
    await ctx.fiber.dispose();
    throw cause;
  }
}

function summary(skill) {
  if (skill?.name !== 'dsh-badge' || typeof skill.description !== 'string' ||
      Buffer.byteLength(skill.description) > 4096 || skill.invocation?.modelInvocable !== true ||
      skill.invocation.userInvocable !== true) throw error('DSH_FAILED');
  // Omit provider locators, local paths, metadata and resource roots.
  return { name: skill.name, description: skill.description,
    invocation: { modelInvocable: true, userInvocable: true } };
}

let loading, closing;
async function invoke(method, params) {
  try {
    const runtime = await (loading ||= load());
    this.signal.throwIfAborted();
    if (method === 'table.read') return runtime.ctx.soduWorkTable.read(params.text);
    const skills = await runtime.skills();
    this.signal.throwIfAborted();
    const options = { signal: this.signal };
    if (method === 'skills.list') {
      const badge = (await skills.list(options)).find(s => s.name === 'dsh-badge');
      return badge ? [summary(badge)] : [];
    }
    if (method !== 'skills.get' || params.name !== 'dsh-badge') throw error('DSH_INVALID_REQUEST');
    const skill = await skills.get('dsh-badge', options);
    const result = summary(skill);
    if (typeof skill.content !== 'string' || Buffer.byteLength(skill.content) > 65536) throw error('DSH_FAILED');
    return { ...result, content: skill.content };
  } catch (cause) {
    // Never forward exceptions from external packages or the local filesystem.
    throw error(['DSH_INVALID_REQUEST', 'DSH_FAILED'].includes(cause?.code) ? cause.code : 'DSH_UNAVAILABLE');
  }
}

const peer = createRpcPeer({
  limits: { incoming: 8, bytes: 512 * 1024 },
  handlers: { invoke },
  send: packet => port ? port.postMessage(packet) : process.send(packet),
});
async function shutdown() {
  if (closing) return;
  closing = true;
  peer.close();
  try { await (await loading)?.ctx.fiber.dispose(); }
  catch { /* The host also bounds teardown when a plugin fails to stop. */ }
  process.exit(0);
}
function receive(packet) {
  if (packet?.shutdown === true) void shutdown();
  else if (!closing) peer.receive(packet);
}
if (port) {
  port.on('message', event => receive(event.data));
  port.on('close', shutdown);
} else {
  process.on('message', receive);
  process.on('disconnect', shutdown);
}
