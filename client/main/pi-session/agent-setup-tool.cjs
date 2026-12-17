'use strict';

const service = require('../agent-runtime/agent-setup-service.cjs');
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

function definitions({ identity, policy, invoke }) {
  if (!identity?.hub || !identity.clientId || !policy || policy.mode === 'readonly') return [];
  return [{ [owned]: true, name, label: '管理执行机底座', defaultActive: false,
    description: 'Manage SoduWork agent runtimes on the Runner explicitly chosen by the user. Use list to discover IDs and inspect the target first. Install or update only when requested. Updates use the supported catalog release. Use status to share actual progress until the job finishes, then inspect the installed version. If unverified, report the pending check and never resubmit automatically. Configure opens trusted settings or returns account setup steps. Pass a model only when the user has chosen it. Never ask for passwords or API keys in chat. Probe runs a real model task and may consume quota. Report installation, account setup and real probe results separately. Never substitute shell commands for this tool.',
    parameters: { type: 'object', properties: {
      action: { type: 'string', enum: service.actions },
      runnerId: { type: 'string', description: 'Exact Runner ID from the user or inventory. Required except for list.' },
      agentKey: { type: 'string', description: 'Exact runtime catalog key. Required except for list.' },
      modelSource: { type: 'string', enum: ['enterprise', 'personal', 'local', 'vendor'], description: 'Configure only. Use enterprise for organization models, personal for models added to the SoduWork account, local for device-only models, or vendor for the CLI account.' },
      modelName: { type: 'string', maxLength: 300, description: 'Configure only. Model explicitly chosen by the user.' },
      provider: { type: 'string', maxLength: 160, description: 'Configure only. Provider ID or label to disambiguate a chosen model.' },
    }, required: ['action'], additionalProperties: false },
    async execute(_id, args, signal) {
      if (!service.valid(args)) throw Error('底座工具的操作、执行机或底座标识无效。');
      const result = await invoke(args, signal);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
    } }];
}

module.exports = { definitions, name, prepare, currentTurn: session => turns.get(session) };
