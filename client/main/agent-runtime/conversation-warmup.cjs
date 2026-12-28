'use strict';

// Only prepare reusable inputs. Session creation, access checks, working directory
// binding and model inference still belong to the user's actual request.
function install({ app, auth, pi, session, resources, fetchModel = require('../pi-session/model-config').fetchModel }) {
  let stopped = false, runnerReady = false, scheduled, retry, unsubscribe;
  let generation = 0, piOwner = '', runnerOwner = '';

  async function discover(identity, current, attempt = 0) {
    // Shares the picker's two discovery slots, including custom Runner adapters.
    const result = await session.availableRuntimes(app);
    if (!current()) return;
    if (!result.ok || result.retryable) {
      if (attempt < 2) {
        retry = setTimeout(() => {
          retry = null;
          if (current()) void discover(identity, current, attempt + 1).catch(() => {});
        }, [750, 3000][attempt]);
        retry.unref();
      }
      return;
    }
    // Account-backed CLIs own their login and model selection. For managed
    // adapters share the normal, owner-scoped model-config cache with open().
    const queue = result.availableRuntimes.filter(row => row.transport === 'runner' &&
      row.modelMode === 'managed' && !row.availability?.vendorAccountOnly).values();
    async function worker() {
      for (const row of queue) {
        if (!current()) return;
        try {
          await fetchModel(identity, '', undefined, undefined, false, row.id, { app, allowLocal: true });
        } catch { /* One unavailable provider must not block the remaining adapters. */ }
      }
    }
    await Promise.all([worker(), worker()]);
  }

  function warm() {
    scheduled = null;
    if (stopped) return;
    const owner = auth.localOwner(app);
    if (!owner) return;
    const id = auth.identity(app);
    const token = id && auth.session(app, id.hub, id.clientId);
    if (!token) return;
    const identity = { ...id, session: token };
    const key = JSON.stringify([id.hub, id.clientId, owner]);
    if (piOwner !== key) {
      piOwner = key;
      void pi.prewarm(app, identity, '').catch(() => {});
    }
    if (stopped || !runnerReady || runnerOwner === key) return;
    clearTimeout(retry);
    retry = null;
    runnerOwner = key;
    const epoch = ++generation;
    const signal = auth.lifetimeSignal(identity);
    void discover(identity, () => !stopped && epoch === generation && !signal.aborted).catch(() => {});
  }

  // Session issuance can precede completion of login. Reread the active owner
  // on the next turn, coalescing enrollment, sign-in and Runner startup events.
  function schedule() {
    if (!scheduled && !stopped) scheduled = setImmediate(warm);
  }
  function cancel() {
    ++generation;
    clearTimeout(retry);
    retry = null;
    clearImmediate(scheduled);
    scheduled = null;
    runnerOwner = '';
  }
  function reset() {
    cancel();
    piOwner = '';
    runnerReady = false;
  }
  function dispose() {
    if (stopped) return;
    stopped = true;
    reset();
    app.removeListener('before-quit', dispose);
    unsubscribe?.();
    unsubscribe = null;
  }
  try {
    unsubscribe = auth.onSessionIssued(schedule);
    app.once('before-quit', dispose);
    void pi.loadSdk(app).catch(() => {});
    void resources().then(options => !stopped && pi.prewarmResources(app, options)).catch(() => {});
    void auth.authenticatedIdentity(app).then(schedule).catch(() => {});
  } catch (error) {
    dispose();
    throw error;
  }

  return {
    reset, dispose,
    refresh() { cancel(); piOwner = ''; schedule(); },
    runnerStarted() {
      if (stopped) return;
      cancel();
      if (runnerReady) session.invalidateRuntimes();
      runnerReady = true;
      schedule();
    },
  };
}

module.exports = { install };
