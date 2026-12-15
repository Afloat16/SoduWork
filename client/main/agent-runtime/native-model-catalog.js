'use strict';

// Only the Runner knows which account home an existing native session uses.
const REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const pendingVendorReads = new WeakMap();
function vendorEfforts(row) {
  const levels = Array.isArray(row?.reasoningLevels) ? row.reasoningLevels : [];
  const reasoningLevels = [...new Set(levels.filter(level => typeof level === 'string' && /^[a-z][a-z0-9_-]{0,23}$/.test(level)))];
  return { reasoningLevels, defaultReasoning: reasoningLevels.includes(row?.defaultReasoning) ? row.defaultReasoning : '',
    ...(!Array.isArray(row?.reasoningLevels) ? { levelsKnown: false } : {}) };
}

async function readVendorCatalog(adapterId, runner, ref, model) {
  const { vendorModelRef } = require('../../core/model-choice');
  const unavailable = { ok: false, adapterId, models: [], catalogAvailable: false, retryable: true,
    reason: '无法读取厂商账号模型，请检查 CLI 安装、登录状态和执行机版本。' };
  if (model !== undefined && !vendorModelRef(adapterId, model)) return unavailable;
  try {
    const reply = await runner.rpc('runtime.models', { key: adapterId, ...(ref ? { ref } : {}),
      ...(model ? { model } : {}) }, 30000);
    const data = reply?.data;
    if (!reply?.ok || !data?.ok || data.vendorModels !== true || !Array.isArray(data.models)) return unavailable;
    const models = data.models.filter(row => row?.id && vendorModelRef(adapterId, row.id) && !row.hidden && row.visibility !== 'hide')
      .map(row => ({
        id: row.id, label: String(row.label || row.id).slice(0, 120),
        ...vendorEfforts(row),
      }));
    return { ok: true, adapterId, source: 'acp', vendorModels: true, models, catalogAvailable: data.catalogAvailable === true,
      nativeDefaultAvailable: data.nativeDefaultAvailable === true, defaultModel: vendorEfforts(data.defaultModel),
      retryable: data.retryable === true,
      reason: models.length || data.nativeDefaultAvailable ? '' : unavailable.reason };
  } catch (_) { return unavailable; }
}
async function readCatalog(adapterId, runtime, ref, ensureCompatible, model) {
  if (adapterId !== 'codex' && require('./runtime-catalog').runtime(adapterId)?.vendorModels) {
    const runner = runtime || require('../runner-runtime');
    let requests = pendingVendorReads.get(runner);
    if (!requests) pendingVendorReads.set(runner, requests = new Map());
    const key = JSON.stringify([adapterId, ref || '', model || '']);
    if (!requests.has(key))
      requests.set(key, readVendorCatalog(adapterId, runner, ref, model).finally(() => requests.delete(key)));
    return requests.get(key);
  }
  if (adapterId !== 'codex') return { ok: true, adapterId, models: [] };
  try {
    const runner = runtime || require('../runner-runtime');
    const reply = await runner.rpc('runtime.models', { key: adapterId, ...(ref ? { ref } : {}),
      ...(ensureCompatible ? { ensureCompatible: true } : {}) }, 10000);
    if (reply?.ok && reply.data?.ok && Array.isArray(reply.data.models)) {
      const models = reply.data.models.filter(row => typeof row?.id === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(row.id) && !row.hidden && row.visibility !== 'hide')
        .map(row => ({
          id: row.id, label: String(row.label || row.id).slice(0, 120),
          reasoningLevels: [...new Set((Array.isArray(row.reasoningLevels) ? row.reasoningLevels : [])
            .filter(level => REASONING_EFFORTS.has(level)))],
          defaultReasoning: REASONING_EFFORTS.has(row.defaultReasoning) ? row.defaultReasoning : '',
        }));
      const available = reply.data.catalogAvailable === true;
      const upgradeState = reply.data.upgradeState;
      const upgradeReason = {
        'update-required': 'Codex CLI 版本过低，请到 Agent 管理更新。',
        updating: 'Codex CLI 版本过低，正在自动更新。更新完成后将重新加载模型。',
        'update-failed': 'Codex CLI 更新后仍无法读取模型目录，请到 Agent 管理检查并重试。',
      }[upgradeState];
      return { ok: true, adapterId, models, catalogAvailable: available, retryable: reply.data.retryable === true || !available,
        ...(reply.data.catalogAvailable === false && !upgradeState && !reply.data.models.length && reply.data.nativeDefaultAvailable === true
          ? { nativeDefaultAvailable: true } : {}),
        ...(upgradeReason ? { upgradeState, cliVersion: reply.data.cliVersion } : {}),
        source: reply.data.source === 'codex-native' ? 'codex-native' : 'codex-account-cache',
        reason: models.length ? '' : upgradeReason || (available ? '该 Agent 暂未提供可切换的模型。' : '本机 Codex 模型目录暂时无法读取，请刷新重试。') };
    }
  } catch (_) { /* A disconnected Runner has no authoritative catalog. */ }
  return { ok: false, adapterId, models: [], catalogAvailable: false, retryable: true, reason: '本机 Codex 模型目录暂时无法读取，请刷新重试。' };
}
async function list(adapterId, runtime, ref, ensureCompatible = false, model) {
  const reply = await readCatalog(adapterId, runtime, ref, ensureCompatible, model);
  if (adapterId === 'codex' && ensureCompatible && !ref && reply.retryable &&
      !reply.catalogAvailable && !reply.nativeDefaultAvailable && !reply.upgradeState) {
    await new Promise(resolve => setTimeout(resolve, 500));
    return readCatalog(adapterId, runtime, ref, ensureCompatible);
  }
  return reply;
}
module.exports = { list, REASONING_EFFORTS };
