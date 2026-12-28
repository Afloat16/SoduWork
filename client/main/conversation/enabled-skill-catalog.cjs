'use strict';

const capabilities = require('./capabilities');
const { accountScopeKey } = require('../device-auth-request');

function snapshot(resolved) {
  return { skillDirs: resolved.skillDirs, optionalSkillDirs: resolved.optionalSkillDirs,
    capabilityIds: resolved.capabilityIds };
}

// Reuse verified packages while the Hub selection, package revisions and device
// grants agree. A fresh policy at dequeue also picks up changes from other devices.
function create({ app, identity, identityOf, skillDirs, deviceGrants, openingGrants, requested, opening,
  fetchPolicy = capabilities.fetchPolicy, resolve = capabilities.resolve }) {
  const owner = accountScopeKey(identity);
  async function currentIdentity() {
    const current = await identityOf(app);
    if (!current || current.hub !== identity.hub || current.clientId !== identity.clientId ||
        accountScopeKey(current) !== owner) throw Error('账号或服务已变化，请重新打开这条对话');
    return current;
  }
  function fingerprint(policy, grants, revision) {
    return JSON.stringify([policy?.ok, policy?.enabled, policy?.revoked,
      policy?.skills?.map(row => [row.name, row.checksum, row.downloadable, row.scope, row.sourceKey, row.builtIn]),
      grants, revision || '']);
  }
  function activePackagesIntact(store) {
    const active = (previous.skills || []).filter(row => row.deviceOnly);
    if (!active.length) return true;
    const checked = store.runtime(active.map(row => row.name), { cached: true });
    return checked.length === active.length && checked.every(row => row.path && row.installed);
  }
  let previous = opening, key = fingerprint(opening.catalog.policy, openingGrants, opening.catalog.personalRevision);
  let lastPolicy = opening.catalog.policy?.ok ? opening.catalog.policy : null;
  let checkedAt = Date.now();
  const timeoutMs = 4000;
  let pending;
  const read = current => fetchPolicy(current, timeoutMs, undefined, true, app);
  return {
    allowsConnectors: () => (previous.skills || []).some(row => row.name === 'mcp-tools'),
    // Only the read can overlap admission. Keep the policy in the main process
    // and bind it to one dequeue. A stopped or refused turn cannot donate it.
    prefetch(queueId) {
      const request = currentIdentity().then(read);
      request.catch(() => {}); // Admission may reject before refresh runs.
      pending = { queueId, request, started: performance.now() };
    },
    async refresh(queueId) {
      const lookup = pending;
      pending = undefined;
      const current = await currentIdentity();
      let policy = await (queueId && lookup?.queueId === queueId && performance.now() - lookup.started < timeoutMs
        ? lookup.request : read(current));
      if (policy.ok) lastPolicy = policy;
      else if (lastPolicy && !Array.isArray(policy.revoked)) {
        // An outage can drop optional packages, but cannot undo a known opt-out
        // on a built-in device guide while its underlying integration stays ready.
        policy = { ...policy, revoked: capabilities.disabledGuides(lastPolicy) };
      }
      const grants = deviceGrants();
      const store = policy.ok && capabilities.personalStore(app, current);
      const revision = store && store.revision();
      const nextKey = fingerprint(policy, grants, revision);
      // Local prerequisites can be installed or removed during a conversation.
      const changed = key !== nextKey || previous.catalog.runtime?.warning || Date.now() - checkedAt >= 60000 ||
        (revision && !activePackagesIntact(store));
      let next = previous;
      if (changed) {
        next = await resolve({ app, identity: current, policy, skillDirs: skillDirs(),
          deviceGrants: grants, requested, selectedSkills: opening.selectedSkills });
      }
      await currentIdentity();
      if (changed) { previous = next; key = nextKey; checkedAt = Date.now(); }
      return snapshot(previous);
    },
  };
}

module.exports = { create };
