'use strict';

const { fetchWithDeviceAuthRetry } = require('./device-auth-request');

// Only forward the selected installed file, the requested range and device identity.
async function response(deps, binding, versionId, request, pathname, assertActive) {
  const identity = await (deps.authenticatedIdentityOf || deps.identityOf)?.(deps.app);
  assertActive();
  if (!identity?.hub || !versionId) return new Response(null, { status: 403 });
  const path = pathname.split('/').map(encodeURIComponent).join('/');
  const url = identity.hub.replace(/\/+$/, '') + '/api/v1/plugins/' + encodeURIComponent(binding.pluginId)
    + '/versions/' + encodeURIComponent(versionId) + '/' + path;
  const range = request.headers.get('Range');
  const remote = await fetchWithDeviceAuthRetry(identity, url, {
    method: request.method, redirect: 'error', signal: request.signal, headers: range ? { Range: range } : {},
  }, deps.fetchImpl || global.fetch);
  try { assertActive(); } catch (err) { await remote.body?.cancel(); throw err; }
  const headers = new Headers({
    'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff',
  });
  for (const name of ['Content-Type', 'Content-Range', 'Accept-Ranges', 'Content-Length']) {
    if (remote.headers.has(name)) headers.set(name, remote.headers.get(name));
  }
  if (![200, 206].includes(remote.status) || request.method === 'HEAD') {
    await remote.body?.cancel();
    if (!remote.ok) headers.delete('Content-Length');
    return new Response(null, { status: remote.status, headers });
  }
  const reader = remote.body.getReader();
  return new Response(new ReadableStream({
    async pull(controller) {
      try {
        assertActive();
        const { done, value } = await reader.read();
        assertActive();
        if (done) controller.close(); else controller.enqueue(value);
      } catch (err) {
        await reader.cancel(err).catch(() => {});
        controller.error(err);
      }
    },
    cancel: reason => reader.cancel(reason),
  }), { status: remote.status, headers });
}

module.exports = { response };
