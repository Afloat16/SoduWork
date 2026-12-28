'use strict';

// Only trusted main-process code supplies manifests and activation functions.
// A saved preference can never supply executable code, a path or a dependency.
const { isDeepStrictEqual } = require('node:util');
const { createPluginStore, cloneConfig, validateId } = require('./state.cjs');

function descriptor({ id, version, apiVersion = 1, required = [], optional = [], enabledByDefault = true }) {
  validateId(id);
  if (apiVersion !== 1) throw Error('Unsupported desktop plugin API version');
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) || typeof enabledByDefault !== 'boolean') {
    throw Error('Invalid desktop plugin version or default');
  }
  const services = new Set();
  for (const names of [required, optional]) {
    if (!Array.isArray(names)) throw Error('Desktop plugin dependencies must be service lists');
    for (const name of names) {
      if (services.has(validateId(name))) throw Error('Duplicate desktop service dependency');
      services.add(name);
    }
  }
  return { id, version, apiVersion, required: [...required], optional: [...optional], enabledByDefault };
}

function createDesktopPlugins(context, { file, report = message => console.warn('[desktop]', message) } = {}) {
  const store = createPluginStore(file);
  const entries = new Map();
  const pending = new Map();
  let closed = false, closing, changing = false;
  if (store.warning) report(store.warning);

  function lookup(id) {
    if (closed) throw Error('Desktop plugins are closed');
    if (changing) throw Error('Desktop plugin lifecycle change already in progress');
    const entry = entries.get(id);
    if (!entry) throw Error('Unknown desktop plugin: ' + id);
    return entry;
  }

  // Cordis disposes scopes synchronously. Serialize asynchronous teardown per
  // id, including across unregister/register, without blocking other plugins.
  function track(id, task) {
    pending.set(id, task);
    task.finally(() => { if (pending.get(id) === task) pending.delete(id); });
  }

  // Cordis can call user code before plugin() even returns its disposable.
  // Reject nested control operations before they can overwrite that handle.
  function transition(callback) {
    const previous = changing;
    changing = true;
    try { return callback(); }
    finally { changing = previous; }
  }

  async function idle() {
    while (pending.size) await Promise.all(pending.values());
  }

  function activate(entry, parent) {
    const { id } = entry.manifest;
    const controller = new AbortController();
    const { signal } = controller;
    let cleanup;
    entry.status = 'starting';
    entry.error = null;

    async function release(dispose) {
      try { await dispose(); }
      catch {
        entry.error = 'DISPOSE_FAILED';
        report(id + ': cleanup failed');
      }
    }
    function stop() {
      if (signal.aborted) return;
      controller.abort();
      if (cleanup) track(id, release(cleanup));
    }
    function fail() {
      if (signal.aborted) return;
      stop();
      entry.status = 'failed';
      entry.error = 'START_FAILED';
      report(id + ': activation failed');
    }
    parent.on('dispose', () => {
      stop();
      entry.status = entry.enabled ? 'waiting' : 'disabled';
    });

    async function start() {
      if (signal.aborted) return;
      const before = process.memoryUsage().heapUsed;
      const cpu = process.cpuUsage();
      const time = performance.now();
      let scope, result, failure;
      try {
        // A fresh child per activation keeps a stale async callback from
        // registering effects on the next activation of the dependency scope.
        scope = parent.plugin({
          name: id,
          apply(ctx) {
            // A failed Cordis ready hook can tear down only this child.
            ctx.on('dispose', fail);
            try { result = transition(() => entry.apply(ctx, cloneConfig(entry.config), signal)); }
            catch (error) { failure = error || Error('Plugin setup failed'); }
          },
        });
        if (failure) throw failure;
        if (result?.then) result = await result;
        if (result != null && typeof result !== 'function') throw Error('Expected a cleanup function');
        if (signal.aborted) {
          if (result) await release(result);
          return;
        }
        cleanup = result;
        entry.status = 'active';
      } catch {
        if (signal.aborted) return;
        fail();
        scope?.dispose();
      } finally {
        // Process-wide deltas during activation, not exclusive plugin usage.
        const delta = process.cpuUsage(cpu);
        entry.lastStart = {
          elapsedMs: performance.now() - time,
          cpuMicros: delta.user + delta.system,
          heapDeltaBytes: process.memoryUsage().heapUsed - before,
        };
      }
    }
    const previous = pending.get(id);
    track(id, previous ? previous.then(start) : start());
  }

  function mount(entry) {
    const { id, required, optional } = entry.manifest;
    entry.status = 'waiting';
    entry.error = null;
    entry.scope = transition(() => context.plugin({
      name: id + '-dependencies',
      inject: { required, optional },
      apply(ctx) { activate(entry, ctx); },
    }));
  }

  function unmount(entry) {
    if (entry.scope) transition(() => entry.scope.dispose());
    entry.scope = null;
    entry.status = 'disabled';
  }

  function register(manifest, apply) {
    if (closed) throw Error('Desktop plugins are closed');
    if (changing) throw Error('Desktop plugin lifecycle change already in progress');
    const spec = descriptor(manifest);
    if (entries.has(spec.id)) throw Error('Duplicate desktop plugin: ' + spec.id);
    if (typeof apply !== 'function') throw Error('Missing desktop plugin initializer');
    const preferences = store.get(spec.id) || { enabled: spec.enabledByDefault, config: {} };
    const entry = { manifest: spec, apply, ...preferences, status: 'disabled', error: null, lastStart: null };
    entries.set(spec.id, entry);
    if (entry.enabled) mount(entry);
  }

  function change(entry, enabled, config) {
    if (entry.enabled === enabled && isDeepStrictEqual(entry.config, config)) return false;
    // Failed persistence must leave the running plugin untouched.
    store.set(entry.manifest.id, { enabled, config });
    entry.enabled = enabled;
    entry.config = config;
    unmount(entry);
    if (enabled) mount(entry);
    return true;
  }

  function list() {
    return Array.from(entries.values(), entry => ({
      ...structuredClone(entry.manifest),
      enabled: entry.enabled, status: entry.status, error: entry.error,
      missing: entry.manifest.required.filter(key => context.get(key) == null),
      lastStart: entry.lastStart && { ...entry.lastStart },
    }));
  }

  return {
    register, list, idle,
    setEnabled(id, enabled) {
      const entry = lookup(id);
      if (typeof enabled !== 'boolean') throw Error('Expected a boolean');
      return change(entry, enabled, entry.config);
    },
    configure(id, config) {
      const entry = lookup(id);
      return change(entry, entry.enabled, cloneConfig(config));
    },
    reload(id) {
      const entry = lookup(id);
      if (!entry.enabled) return false;
      unmount(entry);
      mount(entry);
      return true;
    },
    unregister(id, { forget = false } = {}) {
      const entry = lookup(id);
      if (forget) store.remove(id);
      unmount(entry);
      entries.delete(id);
    },
    dispose() {
      if (closed) return closing;
      if (changing) throw Error('Desktop plugin lifecycle change already in progress');
      closed = true;
      for (const entry of [...entries.values()].reverse()) unmount(entry);
      entries.clear();
      // Services and scopes are detached above. A non-cooperative initializer
      // must not hold the Cordis root (or the desktop's shutdown) indefinitely.
      if (!pending.size) return closing = Promise.resolve();
      let timer;
      const deadline = new Promise(resolve => {
        timer = setTimeout(() => {
          for (const id of pending.keys()) report(id + ': shutdown timed out');
          pending.clear();
          resolve();
        }, 1000);
      });
      return closing = Promise.race([idle(), deadline]).finally(() => clearTimeout(timer));
    },
  };
}

module.exports = { createDesktopPlugins };
