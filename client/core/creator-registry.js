/* The main process and renderer share the same trusted creator identities. */
(function (global) {
  'use strict';
  const ids = Object.freeze({
    plugin: 'local:plugin-builder',
    skill: 'local:skill-studio',
    connector: 'local:mcp-studio',
  });
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = ids;
    return;
  }

  // Only bundled modules contribute behavior. Catalogs and model output are data.
  const entries = new Map();
  // Reserve host controls even if a module fails to load or is replaced.
  const selectors = Object.freeze({
    plugin: '.nplugin-draft[data-skill-package="false"] [data-install-plugin-draft]',
    skill: '.nplugin-draft[data-skill-package="true"] [data-install-plugin-draft]',
    connector: '[data-open-connector-draft]',
  });
  function artifactTarget(target) {
    for (const [kind, selector] of Object.entries(selectors)) {
      const button = target.closest(selector);
      if (button) return { button, entry: get(kind) };
    }
  }
  const handles = method => method === 'connector';
  const listeners = new Set();
  const get = kind => entries.get(kind);
  const all = () => Object.keys(ids).map(get).filter(Boolean);
  // Render-time hooks are synchronous. Never treat a pending Promise as a decision
  // or forward an exception that may include the user's input.
  function read(fn, fallback) {
    try {
      const value = fn();
      if (typeof value?.then !== 'function') return value;
      Promise.resolve(value).catch(() => {});
    } catch { /* The caller decides whether to skip the hook or stop the action. */ }
    return fallback;
  }
  function register(definition) {
    const { kind, pluginId, pending, artifact, apiVersion = 1, parentKind } = definition || {};
    if (typeof kind !== 'string' || !Object.hasOwn(ids, kind) || ids[kind] !== pluginId ||
        apiVersion !== 1 || typeof definition.matches !== 'function' ||
        typeof definition.title !== 'string' || !definition.title.trim() ||
        parentKind !== undefined && (typeof parentKind !== 'string' || !Object.hasOwn(ids, parentKind) || parentKind === kind) ||
        definition.selectionTitle !== undefined && typeof definition.selectionTitle !== 'string' ||
        ['plan', 'project', 'projectPrivate', 'inputs', 'provider', 'afterInstall', 'shortcuts', 'shortcut'].some(name =>
          definition[name] !== undefined && typeof definition[name] !== 'function') ||
        !!definition.shortcuts !== !!definition.shortcut)
      throw new TypeError('Invalid built-in creator');
    if (entries.has(kind)) throw new Error('Creator already registered: ' + kind);
    if (pending !== undefined && (!pending || !handles(kind) || pending.method !== kind || typeof pending.start !== 'function' ||
        typeof pending.cancel !== 'function' || typeof pending.status !== 'function' ||
        pending.expired !== undefined && typeof pending.expired !== 'string'))
      throw new TypeError('Invalid creator request handler');
    if (artifact !== undefined && (!artifact || typeof artifact.read !== 'function' || typeof artifact.start !== 'function' ||
        artifact.selector !== undefined && artifact.selector !== selectors[kind]))
      throw new TypeError('Invalid creator artifact handler');
    const entry = Object.freeze({ ...definition, apiVersion, pending: pending && Object.freeze({ ...pending }),
      artifact: artifact && Object.freeze({ ...artifact, selector: selectors[kind] }) });
    entries.set(kind, entry);
    return entry;
  }
  function mount(definition) {
    const entry = read(() => register(definition));
    if (!entry) global.console?.warn('Skipped an invalid or incompatible built-in creator.');
    return entry;
  }
  function remove(entry) {
    if (!entry || entries.get(entry.kind) !== entry) return false;
    entries.delete(entry.kind);
    for (const fn of [...listeners]) read(() => fn(entry));
    return true;
  }
  function onRemove(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }
  global.SoduWorkCreatorRegistry = Object.freeze({ ids, register, mount, remove, get, all, onRemove, handles, artifactTarget, read });
})(typeof window === 'object' ? window : globalThis);
