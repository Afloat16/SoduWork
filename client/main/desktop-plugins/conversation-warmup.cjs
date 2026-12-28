'use strict';

// Runner can start while the optional plugin is disabled. Remember its
// readiness, never an account, a credential or a disposed service instance.
function createWarmupBridge(context) {
  const current = () => context.get('soduWorkConversationWarmup');
  let runnerReady = false;
  return {
    reset() { runnerReady = false; current()?.reset(); },
    refresh() { current()?.refresh(); },
    runnerStarted() { runnerReady = true; current()?.runnerStarted(); },
    register(plugins, dependencies) {
      plugins.register(require('./conversation-warmup.plugin.json'), ctx => {
        const service = require('../agent-runtime/conversation-warmup.cjs').install(dependencies());
        ctx.on('dispose', service.dispose);
        ctx.set('soduWorkConversationWarmup', service);
        if (runnerReady) service.runnerStarted();
      });
    },
  };
}

module.exports = { createWarmupBridge };
