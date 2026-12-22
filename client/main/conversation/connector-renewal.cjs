'use strict';

const proxy = require('../pi-session/app-mcp-proxy.cjs');
const tags = require('../../core/connector-tags');
const routing = require('./connector-routing.cjs');
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const requireValid = value => { if (!value) throw Error('连接授权已变化'); };
function stopped(id) {
  const text = '未能继续读取。请核对原连接的授权，勿自动重试或切换账号。';
  return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text }] } };
}

// Never pass a Hub renewal proof, ticket or connector configuration through
// the agent's loopback endpoint. Only the triggering read can be replayed.
async function create({ choice, turn, url, ticket, lifetime, interact, authorize, fetchImpl = global.fetch,
  verified, permitted, catalog, probe, request, timeoutMs, conversationId, onRenewed, results, localDispatch }) {
  const renewable = choice.kind === 'personal' && tags.isManaged(choice.provider);
  requireValid(choice.mode === 'read' && (renewable || results || localDispatch) &&
    /^https?:$/.test(new URL(url).protocol));
  let renewal;
  async function renew(renewalProof, signal) {
    const bounded = (target, init = {}) => fetchImpl(target, { ...init, redirect: 'error',
      signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal });
    async function snapshot(selected, recheckPolicy = false) {
      const owner = await authorize(signal, recheckPolicy);
      const data = await catalog(owner, bounded, AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]), true);
      const bindings = data.managedBindings?.filter(item => item.id === choice.provider);
      requireValid(bindings?.length === 1 && bindings[0].actor === 'user');
      const rows = data.personal.filter(row => row.id === choice.id);
      requireValid(rows.length === 1);
      selected ||= { ...choice, revision: rows[0].readRevision };
      const row = routing.locate(data, selected, permitted);
      requireValid(row?.readAvailable === true && row.readRevision && row.approvedTarget === choice.target &&
        row.oauth?.provider === choice.provider && row.oauth.connectionId);
      return { grants: new Set(data.personal.map(item => item.oauth?.connectionId)), row, selected, data };
    }
    const prior = await snapshot(choice);
    await authorize(signal, true);
    const answer = await interact({ kind: 'setup', setup: true, renewing: true, provider: choice.provider,
      title: '重新登录并继续', label: choice.server, reconnectId: choice.id, tags: tags.safe(prior.row.tags) }, turn, signal);
    requireValid(answer?.action === 'connected' && answer.id === choice.id);
    const { row, selected } = await snapshot(null, true);
    requireValid(row.readRevision !== choice.revision &&
      JSON.stringify(row.tags || []) === JSON.stringify(prior.row.tags || []) &&
      !prior.grants.has(row.oauth.connectionId));
    requireValid(await probe(await authorize(signal, false), bounded, signal, row, selected) === 'verified');
    const connectorSelection = { id: choice.id, name: choice.server, kind: choice.kind,
      mode: choice.mode, revision: selected.revision };
    const { mcpGrant } = await request(await authorize(signal, true), {
      pluginIds: [], personalMcpServers: [choice.server], resourceProtocol: 1,
      conversationId, connectorSelection, renewalProof,
    }, timeoutMs, bounded);
    requireValid(mcpGrant?.renewalValidated === true && typeof mcpGrant.ticket === 'string' &&
      mcpGrant.ticket && mcpGrant.ticket !== ticket && Array.isArray(mcpGrant.servers) &&
      mcpGrant.servers.length === 1 && mcpGrant.servers[0] === choice.server &&
      Object.entries(connectorSelection).every(([key, value]) => mcpGrant.connectorSelection?.[key] === value));
    const fresh = await snapshot(selected);
    requireValid(fresh.row.oauth.connectionId === row.oauth.connectionId);
    onRenewed?.(fresh.data, fresh.row);
    return mcpGrant.ticket;
  }

  const connection = {
    url, token: ticket, revision: choice.revision, readCurrent: () => connection,
    async invoke(body, disconnected) {
      requireValid(plain(body) && body.jsonrpc === '2.0');
      const { id, method, params } = body;
      if (method === 'notifications/initialized') return null;
      if (!['string', 'number'].includes(typeof id) || !['initialize', 'tools/list', 'tools/call', 'ping'].includes(method))
        return stopped(id);
      const args = params?.arguments;
      const read = method === 'tools/call' && params?.name === 'plugin_mcp_call';
      if (method === 'tools/call' && (!plain(args) || args.server !== choice.server ||
          (read ? typeof args.tool !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(args.tool) : params.name !== 'plugin_mcp_list')))
        return stopped(id);
      if (read && results && !results.matches(args.tool, args.arguments, false))
        return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: results.unavailable }] } };
      const record = read && results?.reading(args.tool, args.arguments);
      const serialized = JSON.stringify(body);
      const signal = AbortSignal.any([disconnected, AbortSignal.timeout(270000), ...(lifetime ? [lifetime] : [])]);
      async function dispatch(capability, replay = false) {
        const actor = await authorize(signal, replay);
        signal.throwIfAborted();
        if (localDispatch) {
          const reply = await localDispatch(actor, JSON.parse(serialized), signal);
          await authorize(signal, false);
          if (read) record?.(reply.result);
          return reply;
        }
        const response = await fetchImpl(url, { method: 'POST', redirect: 'error', signal, body: serialized,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + capability } });
        requireValid(response.ok);
        const reply = await response.json();
        requireValid(reply?.jsonrpc === '2.0' && reply.id === id && !reply.error && plain(reply.result));
        const { _meta, ...result } = reply.result;
        const marker = _meta?.soduwork;
        if (marker?.code !== 'managed_reauth_required') {
          await authorize(signal, false);
          if (read) record?.(result);
          return { jsonrpc: '2.0', id, result };
        }
        // A network error, provider text or repeated challenge is never a reason to retry.
        requireValid(renewable && read && verified && capability === ticket && result.isError === true &&
          typeof marker.renewalProof === 'string' && marker.renewalProof.length <= 512 && marker.renewalProof.trim());
        // Parallel reads share one prompt. Cancellation closes this lease to further reads.
        renewal ||= renew(marker.renewalProof, signal);
        return dispatch(await renewal, true);
      }
      try { return await dispatch(renewal ? await renewal : ticket); }
      catch { return stopped(id); }
    },
  };
  return proxy.create(connection);
}
module.exports = { create };
