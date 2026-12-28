'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { accountScopeKey } = require('../device-auth-request');
const { createChild } = require('./dsh-market-process.cjs');
const { cloneConfig } = require('./state.cjs');

const DEFAULT_SOURCE = 'https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json';
const rejected = code => Object.assign(Error(code), { code });
function owner(identity) {
  const id = accountScopeKey(identity);
  if (!id || !identity?.clientId || !identity.hub) return '';
  return crypto.createHash('sha256').update(JSON.stringify([identity.hub, identity.clientId, id])).digest('hex');
}

async function versionOf(root) {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  if (pkg.name !== '@deepseek-ai/dsh' || typeof pkg.version !== 'string') throw rejected('DSH_UNAVAILABLE');
  return pkg.version;
}

function enabledBundles(installed) {
  return installed.filter(row => row.enabled).map(({ name, version }) => ({ name, version }));
}

function checkBundles(installed, expected) {
  const pending = new Map(expected.map(row => [row.name, row.version]));
  if (pending.size !== expected.length) throw rejected('DSH_PROFILE_CHANGED');
  for (const { name, version } of enabledBundles(installed)) {
    if (!version || pending.get(name) !== version) throw rejected('DSH_PROFILE_CHANGED');
    pending.delete(name);
  }
  if (pending.size) throw rejected('DSH_PROFILE_CHANGED');
}

function createMarket({ root, app, account, service, identityOf, confirm, spawn = createChild, idleMs = 45000 }) {
  const home = path.join(app.getPath('userData'), 'dsh-extensions', account);
  const lifetime = new AbortController();
  let manager, runtime, busy = false, timer;
  const current = () => !!account && !lifetime.signal.aborted && owner(identityOf(app)) === account;
  function check() {
    if (!current()) throw rejected('DSH_ACCOUNT_CHANGED');
  }

  // The discovery process holds the search index only while browsing.
  // An explicitly started native profile has its own, independent lifecycle.
  async function catalog(action, payload) {
    check();
    clearTimeout(timer);
    if (!manager) {
      const child = await spawn({ root, home, onExit() { if (manager === child) manager = null; } });
      if (!current()) { await child.close(); throw rejected('DSH_ACCOUNT_CHANGED'); }
      manager = child;
    }
    const worker = manager;
    try {
      const result = await worker.call(action, payload, lifetime.signal);
      check();
      return result;
    } finally {
      if (worker === manager) {
        timer = setTimeout(() => { manager = null; void worker.close(); }, idleMs);
        timer.unref();
      }
    }
  }

  function revoke(session) {
    if (session !== runtime) return;
    runtime = null;
    session.stop.abort();
    for (const remove of session.remove) remove();
  }

  async function stop() {
    const session = runtime;
    if (!session) return;
    revoke(session);
    await session.child.close();
  }

  async function approve(action, data) {
    check();
    if (!await confirm(action, data)) throw rejected('DSH_CANCELLED');
    check();
  }

  function publish(session, items, selected) {
    // Reserve room for the builtin descriptions and the extension. prefix
    // under the connector transport's 200,000 character limit.
    if (!Array.isArray(items) || items.length > 256 ||
        Buffer.byteLength(JSON.stringify(items)) > 180000) throw rejected('DSH_TOOL_LIMIT');
    const approved = new Map(selected.map(row => [row.name, row.version]));
    for (const item of items) {
      if (!item || typeof item.name !== 'string' || !/^[a-zA-Z0-9][\w.-]{0,63}$/.test(item.name)
          || typeof item.description !== 'string' || item.inputSchema?.type !== 'object') throw rejected('DSH_BAD_TOOL');
      const name = 'extension.' + item.name;
      const id = 'dsh.' + name;
      const definition = { name, description: item.description.slice(0, 512), inputSchema: item.inputSchema };
      // The management worker supplies the approved packages independently
      // of the execution worker. Unmatched tools retain the shared flow only.
      if (typeof item.pluginVersion === 'string' && item.pluginVersion &&
          approved.get(item.pluginName) === item.pluginVersion) definition.pluginName = item.pluginName;
      const details = definition.description.trim() ? { description: definition.description } : {};
      // Some DSH schemas contain keys or nesting that are invalid in desktop
      // metadata. Omit that optional field without breaking existing tools.
      try { Object.assign(details, cloneConfig({ ...details, inputSchema: definition.inputSchema })); }
      catch { /* Keep the original schema in the scoped MCP transport. */ }
      const remove = service.register({ id, source: 'dsh', permission: id, requires: ['mcp'], ...details },
        async (args, scope, signal) => {
          if (session !== runtime || session.pending || scope.extensionOwner !== account ||
              !args || typeof args !== 'object' || Array.isArray(args)) throw rejected('DSH_DENIED');
          const encoded = JSON.stringify(args);
          if (Buffer.byteLength(encoded) > 16384) throw rejected('DSH_DENIED');
          session.pending = true;
          try {
            // External code can have side effects. This approval is per call,
            // even when a previous turn used the same name or arguments.
            signal.throwIfAborted();
            await approve('invoke', { name: item.name, args: encoded, adapterId: scope.adapterId,
              ...(definition.pluginName ? { pluginName: definition.pluginName } : {}) });
            signal.throwIfAborted();
            if (session !== runtime || !scope.authorize({ id, permission: id })) throw rejected('DSH_DENIED');
            const result = await session.child.call('invoke', { name: item.name, args: JSON.parse(encoded) }, signal);
            check();
            return result;
          } finally { session.pending = false; }
        });
      session.remove.push(remove);
      session.tools.push(definition);
    }
  }

  function summary(session) {
    return session?.tools.map(({ name, description, pluginName }) =>
      pluginName ? { name, description, pluginName } : { name, description }) || [];
  }

  async function launch(expected) {
    check();
    const session = { stop: new AbortController(), remove: [], tools: [], leases: 0 };
    session.child = await spawn({ root, home, native: true, onExit() { revoke(session); } });
    runtime = session;
    try {
      check();
      const items = await session.child.call('start', { expected }, session.stop.signal);
      check();
      if (runtime !== session) throw rejected('DSH_STOPPED');
      publish(session, items, expected);
      session.ready = true;
      return { running: true, tools: summary(session) };
    } catch (error) { await stop(); throw error; }
  }

  function checkIdle() {
    if (runtime?.pending || runtime?.leases) throw rejected('DSH_IN_USE');
  }

  async function activateInstalled({ name, version }, selected) {
    try {
      checkBundles(await catalog('enable', { name, enabled: true }), selected);
      return await launch(selected);
    } catch (error) {
      check();
      // A failed activation leaves the downloaded package disabled. Never
      // switch off a replacement that was not part of this transaction.
      try {
        const row = (await catalog('status')).installed.find(item => item.name === name);
        if (row?.version !== version) throw rejected('DSH_PROFILE_CHANGED');
        if (row.enabled) {
          const restored = await catalog('enable', { name, enabled: false });
          if (!restored.some(item => item.name === name && item.version === version && !item.enabled)) {
            throw rejected('DSH_PROFILE_CHANGED');
          }
        }
      } catch {
        check();
        throw rejected('DSH_RESTORE_FAILED');
      }
      if (error?.code === 'DSH_PROFILE_CHANGED') throw error;
      throw rejected('DSH_ACTIVATION_FAILED');
    }
  }

  async function installAndStart(pin) {
    checkIdle();
    if (!pin.name || !pin.version || !pin.revision) throw rejected('DSH_INVALID_REQUEST');
    const target = await catalog('resolve', pin);
    const { name, version } = target;
    if (target.source?.type !== 'npm') throw rejected('DSH_INVALID_REQUEST');
    if (name !== pin.name || version !== pin.version || !version) throw rejected('DSH_INDEX_STALE');
    const before = enabledBundles((await catalog('status')).installed);
    if (before.some(row => row.name === name)) throw rejected('DSH_ENABLED');
    const selected = [...before, { name, version }];
    checkIdle();
    await approve('installAndStart', { target, selected, reload: !!runtime });
    checkBundles((await catalog('status')).installed, before);
    // A turn can acquire a lease even while a native confirmation is open.
    // Check synchronously with revoke() so a new grant cannot slip in.
    checkIdle();
    const reload = !!runtime;
    try {
      if (reload) await stop();
      const installed = await catalog('install', target);
      checkBundles(installed, before);
      if (!installed.some(row => row.name === name && row.version === version && !row.enabled)) {
        throw rejected('DSH_PROFILE_CHANGED');
      }
      return await activateInstalled(target, selected);
    } catch (error) {
      check();
      if (reload) error.restartRequired = true;
      throw error;
    }
  }

  async function request(action, payload = {}) {
    check();
    if (busy) throw rejected('DSH_BUSY');
    busy = true;
    try {
      if (action === 'status') {
        const state = await catalog('status');
        return { source: DEFAULT_SOURCE, ...state, version: await versionOf(root), available: true,
          running: !!runtime?.ready, tools: summary(runtime) };
      }
      if (action === 'stop') { await stop(); return { running: false }; }
      const { name, version, revision, enabled, locale, query, offset, limit } = payload;
      if (action === 'marketPage') return await catalog(action, { locale, offset, revision });
      if (action === 'refresh') {
        const source = require('./dsh-market-source.cjs').validateSource(payload.source);
        if (new URL(source).search) throw rejected('DSH_MARKET_INVALID_SOURCE');
        return await catalog('refresh', { source, locale });
      }
      if (action === 'search') return await catalog('search', { locale, query, offset, limit });
      if (action === 'installAndStart') return await installAndStart({ name, version, revision });
      if (runtime) throw rejected('DSH_RUNNING');
      if (action === 'start') {
        const selected = (await catalog('status')).installed.filter(row => row.enabled);
        if (!selected.length) throw rejected('DSH_NO_BUNDLE');
        await approve('start', selected);
        return await launch(enabledBundles(selected));
      }
      if (action === 'install') {
        const target = await catalog('resolve', { name, version, revision });
        await approve('install', target);
        return await catalog('install', target);
      }
      if (action === 'remove' || action === 'enable') return await catalog(action, { name, enabled });
      throw rejected('DSH_INVALID_REQUEST');
    } finally { busy = false; }
  }

  return {
    account, request,
    grant(identity) {
      if (!runtime?.ready || !current() || owner(identity) !== account) return null;
      const session = runtime;
      function acquire() {
        check();
        if (session !== runtime) throw rejected('DSH_STOPPED');
        session.leases++;
        let released = false;
        return () => {
          if (!released) session.leases--;
          released = true;
        };
      }
      return { tools: session.tools, account, signal: session.stop.signal, acquire };
    },
    async dispose() {
      lifetime.abort();
      clearTimeout(timer);
      const child = manager;
      manager = null;
      await Promise.all([stop(), child?.close()]);
    },
  };
}

module.exports = { createMarket, owner };
