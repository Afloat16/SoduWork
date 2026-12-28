'use strict';

// A profile can run multiple bundles. Neither a tool prefix nor the number of
// enabled bundles establishes ownership. Only the native adapter can bind it.
function project({ installed, running, tools, selections = [] }) {
  const groups = new Map();
  const choices = new Map(selections.map(item => [item.pluginName, item.pluginId]));
  for (const tool of tools) {
    if (!tool.pluginName) continue;
    if (!groups.has(tool.pluginName)) groups.set(tool.pluginName, []);
    groups.get(tool.pluginName).push(tool);
  }
  return installed.map(({ name, version, enabled }) => {
    const state = !enabled ? 'disabled' : running ? 'running' : 'idle';
    const owned = groups.get(name) || [];
    const pluginId = choices.get(name);
    return {
      key: name, title: name, version, state, tools: owned,
      action: owned.length && pluginId ? { type: 'compose', pluginId } : undefined,
    };
  });
}

function register(plugins) {
  plugins.register(require('./dsh-ui.plugin.json'), ctx => {
    const service = ctx.get('soduWorkUiExtensions');
    ctx.on('dispose', service.register('dsh', project));
  });
}

module.exports = { register };
