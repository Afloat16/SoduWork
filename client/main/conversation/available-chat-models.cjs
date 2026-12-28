'use strict';

const auth = require('../device-auth-request');
const context = require('../agent-runtime/process-context');
const { boundedJSON } = require('../model-response-json.cjs');

function usable(row) {
  return row && row.enabled !== false && row.available !== false && row.unavailable !== true &&
    (!row.modality || row.modality === 'chat') && row.capabilityProfile?.streaming?.state !== 'unsupported';
}

// Only public organization display names may enter the conversation. Never
// serialize picker rows, private aliases, provider metadata or local IDs.
function publicName(row) {
  if (row.own !== false || row.localOnly || row.personal || row.selectionName ||
      /^(?:local|mine)$/.test(row.keyFrom) || /^device:/.test(row.providerId) ||
      /^(?:local|personal-row|unavailable):/.test(row.name)) return '';
  const name = String(row.label || row.name || '').trim();
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._+-]{0,95}$/u.test(name) ||
      /(?:\.[a-z]{2,}\b|\d+\.\d+\.\d+\.\d+|\b(?:sk-|bearer |api[_-]?key)|[a-z\d_-]{40})/i.test(name)) return '';
  return name;
}

async function list(identity, signal) {
  const result = { names: [], partial: true };
  const runtime = context.current();
  signal?.throwIfAborted();
  if (runtime) {
    try { return await runtime.availableChatModels(identity, signal); }
    catch { signal?.throwIfAborted(); return result; }
  }
  if (!identity?.hub || !identity.clientId || !auth.accountId(identity) || identity.grantsRevoked) return result;
  const grant = auth.grantLifetime(identity);
  if (!grant || grant.aborted) return result;
  const lifetime = AbortSignal.any([grant, signal, AbortSignal.timeout(6000)].filter(Boolean));
  try {
    // Bypass cached discovery snapshots for a question about current access.
    const url = String(identity.hub).replace(/\/+$/, '') + '/api/v1/my-models';
    const response = await auth.fetchWithDeviceAuthRetry(identity, url,
      { signal: lifetime, redirect: 'error', credentials: 'omit', cache: 'no-store' });
    if (!response.ok) { await response.body?.cancel(); return result; }
    const directory = await boundedJSON(response);
    if (lifetime.aborted || !Array.isArray(directory?.usable) || directory.ok === false ||
        directory.catalogStale || directory.managedCatalogUnavailable) return result;
    const rows = directory.usable.filter(usable);
    const names = rows.map(publicName).filter(Boolean);
    result.names = [...new Set(names)].slice(0, 50);
    result.partial = result.names.length !== rows.length;
    const store = require('../local-model-store.cjs');
    const local = store.publicCatalog(store._readRaw({ migrate: false }));
    if (!Array.isArray(local?.usable) || local.ok === false || local.catalogStale) result.partial = true;
    else result.localCount = local.usable.filter(row => usable(row) && row.localOnly === true).length;
  } catch {
    // Never echo upstream errors or fall back to a previous owner's directory.
    result.partial = true;
  }
  signal?.throwIfAborted();
  return grant.aborted ? { names: [], partial: true } : result;
}

module.exports = { list };
