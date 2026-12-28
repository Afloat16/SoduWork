'use strict';

const { validateId } = require('./state.cjs');

// Project a trusted snapshot on demand. Panels describe host controls only.
// No renderer-supplied callbacks, package markup or new invocation channel.
function panel(item) {
  const { key, title, state, version, tools } = item;
  if (typeof key !== 'string' || !key || typeof title !== 'string' || !title ||
      !['disabled', 'idle', 'running'].includes(state)) throw TypeError('Invalid extension panel');
  const result = {
    key, title, state, version: typeof version === 'string' ? version : '',
    tools: state === 'running' ? tools.map(({ name, description }) => ({
      name: String(name), description: String(description || ''),
    })) : [],
  };
  const action = item.action;
  if (state === 'running' && action?.type === 'compose' && typeof action.pluginId === 'string' && action.pluginId) {
    result.action = { type: 'compose', pluginId: action.pluginId };
  }
  return result;
}

function register(plugins) {
  plugins.register(require('./ui-extensions.plugin.json'), (ctx, _config, signal) => {
    const providers = new Map();
    ctx.on('dispose', () => providers.clear());
    ctx.set('soduWorkUiExtensions', Object.freeze({
      register(source, project) {
        signal.throwIfAborted();
        if (providers.has(validateId(source)) || typeof project !== 'function') throw TypeError('Invalid UI provider');
        const entry = { project };
        providers.set(source, entry);
        return () => { if (providers.get(source) === entry) providers.delete(source); };
      },
      panels(source, snapshot) {
        const entry = providers.get(source);
        if (signal.aborted || !entry) return [];
        const keys = new Set();
        return entry.project(snapshot).map(item => {
          const row = panel(item);
          if (keys.has(row.key)) throw TypeError('Duplicate extension panel');
          keys.add(row.key);
          return row;
        });
      },
    }));
  });
}

module.exports = { register };
