'use strict';

const { createHash } = require('node:crypto');
const generation = require('../conversation/chat-image-generation.cjs');
const grants = require('../pi-session/plugin-grant');
const server = 'soduwork-images';
const tool = { name: 'generate_image',
  description: 'Generate an original image with the configured image model and save it in this conversation workspace.',
  inputSchema: { type: 'object', properties: { prompt: { type: 'string', minLength: 1, maxLength: 12000 } },
    required: ['prompt'], additionalProperties: false } };

function selected(state, opts, next) {
  const policy = state.nextAccessPolicy || state.accessPolicy || opts.accessPolicy;
  const readOnly = policy ? policy.mode === 'readonly' : opts.readOnly;
  if (readOnly || state.model?.capabilityProfile?.toolCalling?.state === 'unsupported' ||
      opts.taskRef || state.taskBindings?.view().taskIds.length ||
      state.intent === 'goal' || state.goalVisible || state.taskGoalContract ||
      state.goalEnabled || next.options.taskId || next.options.controlled || next.options.internal ||
      next.options.goalMode || next.options.source === 'automation') return null;
  return generation.route(state.model);
}

function sameRoute(state, opts, next, expected) {
  const current = selected(state, opts, next);
  return current?.name === expected.name && current?.providerId === expected.providerId;
}

async function acquire({ app, handle, identity, selected, localChatRef, turnId, isCurrent, onLocalUsage, onFile }) {
  const account = (require('./process-context').current()?.grantLifetime ||
    require('../device-auth-request').grantLifetime)(identity);
  account?.throwIfAborted();
  const lifetime = new AbortController();
  const signal = account ? AbortSignal.any([account, lifetime.signal]) : lifetime.signal;
  const owner = handle.deliveryOwner;
  function assertCurrent() {
    if (!isCurrent() || handle.deliveryOwner !== owner) lifetime.abort();
    signal.throwIfAborted();
  }
  const requests = new Map();
  const connection = { url: 'http://127.0.0.1', readCurrent() { assertCurrent(); return connection; },
    async invoke(body) {
      assertCurrent();
      const reply = result => ({ jsonrpc: '2.0', id: body.id, result });
      const error = (code, message) => ({ jsonrpc: '2.0', id: body.id, error: { code, message } });
      if (body.method === 'initialize') return reply({ protocolVersion: '2025-03-26',
        serverInfo: { name: server, version: '1' }, capabilities: { tools: {} } });
      if (body.method === 'notifications/initialized') return null;
      if (body.method === 'ping') return reply({});
      if (body.method === 'tools/list') return reply({ tools: [tool] });
      if (body.method !== 'tools/call') return error(-32601, 'Unknown method');
      const args = body.params?.arguments;
      if (body.params?.name !== tool.name || typeof args?.prompt !== 'string' ||
          !args.prompt.trim() || args.prompt.length > 12000 || Object.keys(args).length !== 1)
        return error(-32602, 'Expected generate_image with a single image prompt');
      const text = args.prompt.trim();
      // Each bridge process starts its own RPC sequence. Replayed calls to the
      // same description in this turn must share the original provider request.
      const id = createHash('sha256').update(text).digest('hex');
      if (!requests.has(id)) requests.set(id, generation.generate({ selected, localChatRef, handle, identity, text, checkCurrent: assertCurrent,
        generationId: turnId + ':' + id, signal, onLocalUsage }).then(file => {
        assertCurrent();
        onFile(file);
        return { content: [{ type: 'text', text: JSON.stringify({ file: file.relative }) }] };
      }, error => ({ isError: true, content: [{ type: 'text', text: error.message }] })));
      return reply(await requests.get(id));
    } };
  assertCurrent();
  let configFile, unsubscribe, proxy, closed = false;
  function cleanup() {
    if (closed) return;
    closed = true;
    account?.removeEventListener('abort', cleanup);
    lifetime.abort();
    unsubscribe?.();
    proxy?.cleanup();
    grants.removeConfig(app, configFile);
  }
  try {
    const bridge = grants._bridgePath(app);
    proxy = await require('../pi-session/app-mcp-proxy.cjs').create(connection);
    assertCurrent();
    configFile = grants.writeServers(app, handle.ref, { [server]: {
      type: 'http', url: proxy.url, headers: { Authorization: 'Bearer ' + proxy.token }, appLease: true, toolTimeoutSeconds: 300,
    } });
    unsubscribe = handle.on(() => { if (!isCurrent() || handle.deliveryOwner !== owner) cleanup(); });
    account?.addEventListener('abort', cleanup, { once: true });
    const processSpec = { command: 'node', args: [bridge, '--config', configFile, 'call', server, tool.name],
      env: { SODUWORK_MCP_ARGS_STDIN: '1' } };
    return { cleanup, redact: text => String(text || '').split(proxy.token).join('[已隐藏凭据]'), guide: [
      'For an original image requested in this turn, use the configured SoduWork generate_image tool.',
      'Launch this exact argument array with a shell-free subprocess API. Merge the listed environment variable into the process environment.',
      JSON.stringify(processSpec),
      'Write UTF-8 JSON {"prompt":"the requested image description"} to stdin and close stdin. Use a JSON serializer for the prompt. Never interpolate the prompt or paths into shell source.',
      'Use the returned workspace file path in the response. Keep the private bridge configuration out of outputs.',
    ].join('\n') };
  } catch (error) {
    cleanup();
    // Optional tool setup can fail independently of the underlying chat.
    // Account revocation remains authoritative for the entire operation.
    account?.throwIfAborted();
    return null;
  }
}

module.exports = { selected, sameRoute, acquire };
