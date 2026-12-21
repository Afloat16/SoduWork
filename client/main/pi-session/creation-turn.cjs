'use strict';
const credentials = require('../../core/creation-credentials');
const secretFile = require('../../core/connector-secret-file');

// Only host-owned catalog IDs confer a creation context. A name, key, prompt,
// renderer flag or reference to a creator in an attachment cannot activate it.
const { plugin: BUILDER_ID, skill: SKILL_STUDIO_ID, connector: MCP_STUDIO_ID } = require('../../core/creator-registry');
const creators = new Set([BUILDER_ID, SKILL_STUDIO_ID, MCP_STUDIO_ID]);
const secretWarning = '创建材料中可能含有凭据。请移除密码、密钥或令牌，改用占位符，授权时再安全填写。';

function selected(ids) {
  return Array.isArray(ids) && ids.some(id => creators.has(id));
}

function failure(reason) {
  return { ok: false, failureKind: 'plugin-grant', retrySafe: true, reason };
}

function containsTemplate(text, turn, open) {
  return [text, turn?.inputPreparation?.userText, open?.sessionTitle].some(secretFile.marked) ||
    (Array.isArray(open?.contextPrompts) && open.contextPrompts.some(secretFile.marked)) ||
    (Array.isArray(turn?.plugins) && turn.plugins.some(row => Object.values(row?.inputValues || {}).some(secretFile.marked)));
}

function check(ids, turn, text, open) {
  if (!selected(ids)) return;
  if (ids.length !== 1 || turn.skills?.length)
    return failure('创建时一次只能使用一个创建助手，请取消其他插件和技能后重试。');
  if (turn.source === 'automation' || turn.controlled || turn.taskExecution?.acceptanceOnly)
    return failure('请另开普通对话进行创建。');
  if (ids[0] === MCP_STUDIO_ID && [text, turn.inputPreparation?.userText, turn.promptText, open?.sessionTitle,
    ...(Array.isArray(open?.contextPrompts) ? open.contextPrompts : []),
    ...(turn.pluginInputs || []).flatMap(row => Object.values(row.inputValues || {}))].some(value => credentials.configuration(value, true)))
    return failure('请只发送连接名称和标签，在卡片中填写连接配置。');
  if ([text, turn.inputPreparation?.userText, turn.promptText, open?.sessionTitle].some(credentials.contains) ||
      (Array.isArray(open?.contextPrompts) && open.contextPrompts.some(credentials.contains)) ||
      turn.pluginInputs?.some(row => Object.entries(row.inputValues || {}).some(([key, value]) =>
        credentials.contains(value) || credentials.contains(key + '=' + value))))
    return failure(secretWarning);
}

function checkResolution(ids, plugins, servers) {
  if (!selected(ids) && !selected(plugins.map(item => item.pluginId))) return;
  if (ids.length !== 1 || plugins.length !== 1 || plugins[0].pluginId !== ids[0] ||
      plugins[0].capabilities?.mcpServers?.length || servers?.length)
    return failure('创建助手或连接器授权与本轮选择不符，请重新选择。');
}

module.exports = { BUILDER_ID, SKILL_STUDIO_ID, MCP_STUDIO_ID, selected, check, checkResolution, secretWarning,
  containsTemplate, templateWarning: secretFile.warning };
