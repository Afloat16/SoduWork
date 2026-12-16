'use strict';

// Model a current Runner, with the same catalog and native permission
// configuration acknowledgement as app/services/access_policy.py.
function runnerAccess(key, catalog = require('../../main/agent-runtime/runtime-catalog')) {
  const access = catalog.runtime(key)?.accessControl;
  if (!access) return undefined;
  return { ...access, canChangeDuringSession: access.supported,
    ...(access.supported && ['copilot', 'omp', 'zeroclaw'].includes(key) ? { nativePermissionConfig: true } : {}) };
}

function runnerDetected(key, catalog) {
  return { ok: true, data: { installed: true, state: 'ready', accessControl: runnerAccess(key, catalog) } };
}

// Direct adapter fixtures bypass the desktop consent dialog. Model its
// affirmative response only for an explicit interactive full-access test.
function interactiveGrant(key, cwd) {
  return key === 'freehand' ? { accessPolicy: require('../../main/access-control/policy').create('full', cwd) } : {};
}

module.exports = { runnerAccess, runnerDetected, interactiveGrant };
