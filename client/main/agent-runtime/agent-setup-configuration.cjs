'use strict';

const defaults = require('../local-agent-model-store.cjs');
const catalog = require('../local-model-store.cjs');
const runtimes = require('./runtime-catalog');
let openSettings, modelsChanged;

function install({ open, changed }) {
  openSettings = open;
  modelsChanged = changed;
}

function valid(input) {
  const sources = ['enterprise', 'personal', 'local', 'vendor'];
  const field = (value, limit) => typeof value === 'string' && value.trim() === value &&
    value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value);
  return Object.keys(input).every(key => ['action', 'runnerId', 'agentKey', 'modelSource', 'modelName', 'provider'].includes(key)) &&
    (input.modelSource === undefined || sources.includes(input.modelSource)) &&
    (input.modelName === undefined || (['enterprise', 'personal', 'local'].includes(input.modelSource) && field(input.modelName, 300))) &&
    (input.provider === undefined || (input.modelName !== undefined && field(input.provider, 160)));
}

function capabilities(machine, agent, local) {
  const runtime = runtimes.runtime(agent.key);
  const onDevice = machine.scope === 'current-instance' || !machine.scope && machine.isCurrentDevice === true;
  const managed = agent.modelPick === true && runtime?.modelMode === 'managed';
  const vendor = runtime?.modelMode === 'account' || runtime?.vendorModels === true && agent.vendorModels === true;
  const modelSources = [...(managed ? ['enterprise', 'personal'] : []), ...(managed && onDevice ? ['local'] : []), ...(vendor ? ['vendor'] : [])];
  return { modelSources, ...(local?.unavailable ? { localModelUnavailable: true } : {}),
    ...(agent.cliModelConfig === true ? { cliModelConfig: true } : {}) };
}

function matchesChoice(row, input) {
  return (!input.provider || [row.providerId, row.provider, row.providerName].includes(input.provider)) &&
    [row.selectionName, row.name, row.modelName, row.label].includes(input.modelName);
}

async function run({ input, identity, machine, agent, models = [], currentIdentity, check, json },
  { localModels = catalog, localDefaults = defaults, open = openSettings, changed = modelsChanged } = {}) {
  const { modelSources } = capabilities(machine, agent);
  const guide = message => ({ state: 'guidance', modelSources, message });
  if (!agent.installed) return guide('请先安装并检查这个底座，再继续配置。');
  if (input.modelSource && !modelSources.includes(input.modelSource))
    return guide('所选执行机的这个底座不支持该模型来源，请使用列出的来源。');
  const onDevice = modelSources.includes('local');
  if (!input.modelName) {
    const useAccount = input.modelSource === 'vendor' || !modelSources.includes('enterprise');
    // Older Runners omit the command kind. A provider or gateway wizard remains the
    // correct entry even when the Runner reports that credentials are missing.
    const cliOnly = agent.setupCommandKind === 'cli' || runtimes.runtime(agent.key)?.setupCommandKind === 'cli';
    const needsLogin = agent.setupState === 'unauthed' || agent.loginAvailable === true ||
      (input.modelSource === 'vendor' && (agent.accountSetup?.command || agent.accountGuide));
    const showCli = cliOnly || agent.cliModelConfig && !needsLogin;
    const mode = useAccount ? (showCli ? 'cli' : 'account') : 'model';
    if (!modelSources.length) return guide('当前 Runner 尚未报告可用的模型配置方式，请更新 Runner 后重新检查。');
    if (!open) return guide('请在所选执行机的底座管理页打开该底座详情，继续配置。');
    await currentIdentity(); check();
    await open({ runnerId: input.runnerId, agentKey: input.agentKey, mode });
    return { state: 'awaiting-user', mode, modelSources, message: mode === 'model'
      ? '已打开该底座的模型选择器。选择企业、账号添加或本机添加的模型后，回到对话检查。'
      : '已打开该底座的账号或 CLI 配置入口。请在厂商授权页或本机终端完成登录，再回到对话检查。请勿在对话中输入密钥、密码或设备码。' };
  }

  // Hub agent defaults belong to the signed-in client. A named remote Runner is not a
  // separate preference scope and must never change this desktop's default.
  if (!onDevice) return guide('远程执行机请在派发任务时选择模型。底座默认模型设置属于当前客户端。');
  const privateChoice = input.modelSource === 'local';
  if (!localDefaults.configured()) return guide('当前客户端的本机默认模型存储不可用，请重新打开客户端再配置。');
  const target = { ...localDefaults.scopeFromIdentity(identity), agentId: agent.key };
  const saved = localDefaults.get(target);
  // Older Hub inventories omit ownership. Ask the authorized model directory for the
  // same metadata the conversation picker uses before resolving a named cloud choice.
  if (!privateChoice && models.some(row => typeof row.own !== 'boolean')) {
    const directory = await json('my-models');
    models = Array.isArray(directory?.usable) ? directory.usable : [];
  }
  const rows = privateChoice ? localModels.get().usable.filter(row => row.localOnly === true && (!row.modality || row.modality === 'chat'))
    : models.filter(row => row.own === (input.modelSource === 'personal') &&
      !row.localOnly && !String(row.name || '').startsWith('local:') &&
      (!agent.managedProvider || !row.providerKind || row.providerKind === 'openai-compat'));
  const matches = rows.filter(row => matchesChoice(row, input));
  if (matches.length !== 1) return guide(matches.length
    ? '同名模型对应多项配置，请指定服务商或使用模型选择器确认具体条目。'
    : '所选来源中找不到可用的匹配模型。请核对模型名称、服务商和底座支持的协议。');

  const row = matches[0], model = row.selectionName || row.name;
  await currentIdentity(); check();
  const write = { ...target, expectedRevision: saved.revision };
  const conflict = () => {
    changed?.();
    return { state: 'conflict', modelSources, message: privateChoice
      ? '配置期间本机默认模型发生变化，请检查当前选择后再试。'
      : '云端已保存所选模型，但本机默认设置同时发生了变化。请检查底座当前的模型选择后再试。' };
  };
  if (!privateChoice) {
    const reply = await json('agent-setup/model', { key: agent.key, model, ...(row.providerId ? { providerId: row.providerId } : {}) }, 'PUT');
    if (reply?.ok !== true || reply.key !== agent.key || reply.model !== model) return guide('未收到匹配的模型保存回执，请检查底座详情再继续。');
    await currentIdentity(); check();
    const current = localDefaults.get(target);
    if (current.revision !== saved.revision && (current.configured || saved.configured)) return conflict();
  }
  try {
    if (privateChoice) localDefaults.set({ ...write, modelName: model });
    else if (saved.configured) localDefaults.remove(write);
  } catch (error) {
    if (error.code === 'LOCAL_AGENT_MODEL_CONFLICT') return conflict();
    throw error;
  }
  changed?.();
  return { state: 'configured', source: input.modelSource, modelSources, message: '已保存这个底座的默认模型，后续新任务可使用该选择。' };
}

module.exports = { install, valid, capabilities, run };
