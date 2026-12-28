'use strict';

const service = require('../agent-runtime/agent-setup-service.cjs');
const { setTimeout: delay } = require('node:timers/promises');
const name = 'soduwork_agent_setup';
const owned = Symbol('SoduWork runtime setup'), turns = new WeakMap();

function prepare(session, ordinaryChat) {
  if (!session.getToolDefinition?.(name)?.[owned]) return () => {};
  const active = session.getActiveToolNames();
  if (ordinaryChat !== active.includes(name)) {
    session.setActiveToolsByName(ordinaryChat ? [...active, name] : active.filter(tool => tool !== name));
  }
  if (!ordinaryChat) { turns.delete(session); return () => {}; }
  const turn = Symbol('ordinary chat turn');
  turns.set(session, turn);
  return () => { if (turns.get(session) === turn) turns.delete(session); };
}

function response(result) {
  return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
}

async function follow(args, result, signal, onUpdate, invoke, wait) {
  const query = { action: 'status', runnerId: args.runnerId, agentKey: args.agentKey };
  const until = Date.now() + 30 * 60 * 1000;
  let misses = 0;
  while (result.state === 'running' || result.state === 'unavailable') {
    signal?.throwIfAborted();
    if (Date.now() >= until || (result.state === 'unavailable' && ++misses > 3)) {
      return { state: 'unavailable', message: '进度跟踪已暂停，安装结果尚未确认。请在原会话查询进度，勿重复提交。' };
    }
    if (result.state === 'running') misses = 0;
    onUpdate?.(response(misses ? { ...result, message: '暂时无法读取进度，正在重连原作业。' } : result));
    const interval = result.idleSeconds >= 30 ? 5000 : 1500;
    await wait(misses ? 3000 * misses : interval, undefined, { signal });
    signal?.throwIfAborted();
    result = await invoke(query, signal);
  }
  return result;
}

function definitions({ identity, policy, invoke, wait = delay }) {
  if (!identity?.hub || !identity.clientId || !policy || policy.mode === 'readonly') return [];
  return [{ [owned]: true, name, label: '管理执行机底座', defaultActive: false,
    description: 'Manage SoduWork agent runtimes on the Runner explicitly chosen by the user. Use list to discover IDs and inspect the target first. Install or update only when requested. Updates use the supported catalog release. Installation and repair track progress and verify the result automatically. Use status to reconnect to an interrupted job or check a probe. Never loop, run shell waits or resubmit automatically. Report pending verification accurately. Configure opens trusted settings or returns account setup steps. Pass a model only when the user has chosen it. Never ask for passwords or API keys in chat. Probe runs a real model task and may consume quota. Report installation, account setup and real probe results separately. Never substitute shell commands for this tool.',
    parameters: { type: 'object', properties: {
      action: { type: 'string', enum: service.actions },
      runnerId: { type: 'string', description: 'Exact Runner ID from the user or inventory. Required except for list.' },
      agentKey: { type: 'string', description: 'Exact runtime catalog key. Required except for list.' },
      modelSource: { type: 'string', enum: ['enterprise', 'personal', 'local', 'vendor'], description: 'Configure only. Use enterprise for organization models, personal for models added to the SoduWork account, local for device-only models, or vendor for the CLI account.' },
      modelName: { type: 'string', maxLength: 300, description: 'Configure only. Model explicitly chosen by the user.' },
      provider: { type: 'string', maxLength: 160, description: 'Configure only. Provider ID or label to disambiguate a chosen model.' },
    }, required: ['action'], additionalProperties: false },
    async execute(_id, args, signal, onUpdate) {
      if (!service.valid(args)) throw Error('底座工具的操作、执行机或底座标识无效。');
      const result = await invoke(args, signal);
      if (result.state === 'running' && ['install', 'update'].includes(result.operation))
        return response(await follow(args, result, signal, onUpdate, invoke, wait));
      return response(result);
    } }];
}

module.exports = { definitions, name, prepare, currentTurn: session => turns.get(session) };
