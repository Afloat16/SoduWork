'use strict';
const crypto = require('node:crypto');
const { connectionScope } = require('../platform-connections/runtime.cjs');
const { changed } = require('./vault.cjs');

function tools(servers) {
  const target = { type: 'string', enum: servers };
  return [
    { name: 'plugin_mcp_list', description: 'List the authorized connector tools.',
      inputSchema: { type: 'object', required: ['server'], properties: { server: target } } },
    { name: 'plugin_mcp_call', description: 'Call an authorized tool using its listed schema.',
      inputSchema: { type: 'object', required: ['server', 'tool'], properties: {
        server: target, tool: { type: 'string' }, arguments: { type: 'object' } } } },
  ];
}

// Both conversation and plugin leases bind exact targets before dispatch.
// Only a single-target conversation can carry a host-approved write.
function capability(service, identity, targets) {
  const byName = new Map();
  if (!targets.length) throw Error(changed);
  for (const target of targets) {
    const { row, choice, operationId } = target;
    if (row?.enabled !== true || row.approved !== true || row.readRevision !== choice.revision ||
        row.name !== choice.server || row.id !== choice.id || choice.kind !== 'personal' || byName.has(row.name) ||
        !(choice.mode === 'read' && row.readAvailable === true || choice.mode === 'confirm' && targets.length === 1 &&
          choice.writeTool && row.writeTool === choice.writeTool && operationId)) throw Error(changed);
    byName.set(row.name, { choice: { ...choice }, operationId, writeTool: row.writeTool });
  }
  return transport(service, identity, byName);
}

function transport(service, identity, byName) {
  const owner = connectionScope(identity);
  const expiresAt = Date.now() + 15 * 60 * 1000;
  const servers = [...byName.keys()];
  let used = false;
  async function dispatch(actor, body, signal, approved = false) {
    signal.throwIfAborted();
    if (Date.now() >= expiresAt || connectionScope(actor) !== owner || body.jsonrpc !== '2.0') throw Error(changed);
    const { method, params, id } = body;
    const reply = result => ({ jsonrpc: '2.0', id, result });
    if (method === 'notifications/initialized') return null;
    if (method === 'initialize') return reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} },
      serverInfo: { name: 'soduwork-plugin', version: '1' } });
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools: tools(servers) });
    const args = params?.arguments;
    const selected = byName.get(args?.server);
    if (method !== 'tools/call' || !selected ||
        !['plugin_mcp_list', 'plugin_mcp_call'].includes(params.name)) throw Error(changed);
    const { choice, operationId, writeTool } = selected;
    const action = params.name === 'plugin_mcp_list' ? 'list' : 'call';
    const writing = action === 'call' && !!writeTool && args.tool === writeTool;
    if (writing) {
      if (used || approved !== true || choice.mode !== 'confirm') throw Error(changed);
      used = true;
    }
    const result = await service.invoke(actor, choice, {
      action, tool: args.tool, arguments: args.arguments ?? {}, confirmed: writing, operationId,
    }, signal);
    const text = JSON.stringify(result);
    if (text.length > 200000) throw Error('连接器结果过长，请缩小范围');
    return reply({ isError: false, content: [{ type: 'text', text }] });
  }
  return { servers, ticket: crypto.randomBytes(32).toString('hex'), dispatch };
}

function grant(service, identity, row, choice, operationId) {
  const { servers, ticket, dispatch } = capability(service, identity, [{ row, choice, operationId }]);
  const selection = { id: choice.id, kind: 'personal', name: row.name, revision: row.readRevision, mode: choice.mode,
    ...(operationId ? { operationId, writeTool: row.writeTool } : {}) };
  return { mcpGrant: { servers, ticket, connectorSelection: selection,
    ...(operationId ? { writeConfirmation: 1 } : {}) }, dispatch };
}

async function plugin(service, identity, rows, authorize) {
  const local = capability(service, identity, rows.map(row => ({ row, choice: {
    kind: 'personal', mode: 'read', server: row.name, id: row.id, revision: row.readRevision,
  } })));
  return listen(local, rows.map(row => row.readRevision).join(':'), authorize);
}

// Builtins own their authorization. Interactive providers must additionally
// obtain native confirmation for each extension call. No connector vault access.
function builtin(service, identity, server, authorize, { interactive = false } = {}) {
  const choice = { kind: 'builtin', mode: interactive ? 'confirm' : 'read', server };
  return listen(transport(service, identity, new Map([[server, { choice }]])), '1', authorize);
}

function listen(local, revision, authorize) {
  const connection = {
    url: 'http://127.0.0.1/mcp', token: local.ticket, revision,
    readCurrent: () => connection,
    async invoke(body, signal) {
      const value = await local.dispatch(await authorize(signal), body, signal);
      await authorize(signal);
      return value;
    },
  };
  return require('../pi-session/app-mcp-proxy.cjs').create(connection);
}

module.exports = { grant, plugin, builtin };
