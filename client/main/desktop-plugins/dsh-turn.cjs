'use strict';

function bind(session, handle, identity) {
  const { ref, adapterId, nativeSessionId } = handle;
  return {
    adapterId, identity,
    isCurrent: () => session.get(ref) === handle && handle.adapterId === adapterId &&
      handle.nativeSessionId === nativeSessionId && !handle.readOnly && !handle.localReplica &&
      !handle.taskRef && !handle.taskIds?.length && !handle.appPluginId && !handle.requirementBotStart &&
      handle.usageSourceType !== 'automation' && handle.intent !== 'goal',
  };
}

// Reuse the revocable plugin MCP transport, including its per-turn
// token, account binding, request size limit and expiry. Only input data goes
// to the DSH process. The session and the lease stay in the desktop process.
async function lease({ service, enabled, signal, server, identity, identityOf, app, lifetime, turn, extensionOwner }) {
  const { accountScopeKey } = require('../device-auth-request');
  const account = accountScopeKey(identity);
  const adapterId = turn?.adapterId;
  const invalid = () => Error('本轮 DSH 工具授权已失效，请检查当前会话、底座与账号');
  const current = () => !signal.aborted && !lifetime?.aborted && turn.isCurrent() === true;
  if (!account || !identity.clientId || !identity.hub || !adapterId || !current()) throw invalid();
  const allowed = new Set(enabled.map(tool => 'dsh.' + tool.name));
  const available = () => service.list({ source: 'dsh', adapterId }).filter(info => allowed.has(info.id));
  if (!available().length) throw Error('当前底座不支持所选 DSH 工具');
  async function authorize(request) {
    request?.throwIfAborted();
    if (!current()) throw invalid();
    const actor = await identityOf(app);
    if (!current() || actor?.hub !== identity.hub || actor?.clientId !== identity.clientId ||
        accountScopeKey(actor) !== account) throw invalid();
    return actor;
  }
  const provider = {
    async invoke(_actor, _choice, request, abort) {
      if (request.action === 'list') {
        const ids = new Set(available().map(info => info.id));
        return { tools: enabled.filter(tool => ids.has('dsh.' + tool.name)) };
      }
      if (typeof request.tool !== 'string' || !allowed.has('dsh.' + request.tool)) throw invalid();
      const id = 'dsh.' + request.tool;
      return service.invoke(id, request.arguments, {
        source: 'dsh', adapterId, extensionOwner, signal: abort,
        authorize: info => current() && info.id === id && info.permission === id,
      });
    },
  };
  const actor = await authorize();
  const connection = await require('../personal-connectors/lease.cjs').builtin(provider, actor, server, authorize,
    { interactive: !!extensionOwner });
  try {
    await authorize();
    return { connection, interactive: !!extensionOwner,
      signal: lifetime ? AbortSignal.any([signal, lifetime]) : signal };
  } catch (error) {
    connection.cleanup();
    throw error;
  }
}

module.exports = { bind, lease };
