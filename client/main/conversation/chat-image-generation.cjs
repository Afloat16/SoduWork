'use strict';

const { createHash } = require('node:crypto');
const localReference = /^local:model-[0-9a-f]{32}$/;

// Capture only the generator identity from the selected chat model's account.
// The provider endpoint and credentials are resolved again when the tool runs.
function managedRoute(rows) {
  const item = (Array.isArray(rows) ? rows : []).find(row => row?.providerKind === 'openai-compat' &&
    row.providerId && row.name && !row.localOnly && !String(row.name).startsWith('local:') &&
    !String(row.providerId).startsWith('device:') && row.available !== false);
  return item ? { providerId: item.providerId, name: item.name } : null;
}

function route(model) {
  const selected = model?.imageGeneration;
  if (model?.modality === 'image' || !selected?.providerId || !selected.name) return null;
  if (model.localOnly ? !localReference.test(selected.name) : String(selected.name).startsWith('local:')) return null;
  return { name: selected.name, providerId: selected.providerId };
}

function accountLifetime(identity) {
  return (require('../agent-runtime/process-context').current()?.grantLifetime ||
    require('../device-auth-request').grantLifetime)(identity);
}

async function generate({ selected, localChatRef, handle, identity, text, generationId, signal = AbortSignal.timeout(250000), checkCurrent, onLocalUsage, fetchImpl = global.fetch }) {
  if (!selected?.providerId || !selected.name || typeof text !== 'string' || !text.trim() || text.length > 12000 || !generationId || !handle?.sessionId) {
    throw Error('缺少可用的图片模型、会话或图片描述');
  }
  const account = accountLifetime(identity);
  if (account) signal = AbortSignal.any([signal, account]);
  signal.throwIfAborted();
  const id = createHash('sha256').update(JSON.stringify([handle.sessionId, generationId])).digest('hex');
  if (localReference.test(selected.name)) {
    try {
      return await require('../pi-session/local-image-turn.cjs').generateFile({ handle, selected, localChatRef, text,
        signal, checkCurrent, onLocalUsage, fetchImpl, reuse: true,
        fileId: createHash('sha256').update(JSON.stringify([id, selected, text])).digest('hex') });
    } catch {
      throw Error('本地图片生成未完成，请检查本机模型设置和输出目录；重新生成前请先确认这次请求的结果。');
    }
  }
  if (String(selected.name).startsWith('local:') || String(selected.providerId).startsWith('device:')) {
    throw Error('本地图片模型选择无效');
  }
  return require('../pi-session/image-turn').generateFile({ handle, identity, fetchImpl, signal, checkCurrent,
    args: { model: selected.name, providerId: selected.providerId, prompt: text, generationId: id } });
}

module.exports = { managedRoute, route, generate, accountLifetime };
