'use strict';

function install({ app, ipcMain, session, identityOf, memories, cloud, publish, BrowserWindow, confirmFullAccess }) {
  const trusted = require('../access-control/preferences').isTrusted;
  async function current(event, ref) {
    if (!trusted(event)) throw Error('请在 SoduWork 客户端中切换 Agent');
    const handle = session.get(ref);
    if (!handle) throw Error('会话已关闭，请重新打开');
    const identity = await identityOf(app);
    if (!identity) throw Error('请先登录');
    if (session.get(ref) !== handle) throw Error('会话已关闭，请重新打开');
    if (!require('../conversation/device-local-continuation.cjs').guard(handle, identity))
      memories.assertOwner(identity, handle.sessionId);
    require('../conversation/requirement-context').identityMatches(handle, identity);
    return handle;
  }
  ipcMain.handle('pi-session-runtime-models', async (event, adapterId, ref, ensureCompatible, model) => {
    try {
      const upgrade = ensureCompatible === true && trusted(event);
      const vendor = require('../agent-runtime/runtime-catalog').runtime(adapterId)?.vendorModels;
      if (vendor && !trusted(event)) return { ok: false, models: [] };
      if (!ref || (!vendor && adapterId !== 'codex')) return await require('../agent-runtime/native-model-catalog').list(adapterId, undefined, undefined, upgrade, model);
      const handle = await current(event, ref);
      if (handle.adapterId !== adapterId || !handle.accountCatalog || cloud.guard(handle))
        return { ok: false, models: [] };
      const catalog = await handle.accountCatalog(upgrade, model);
      if (await current(event, ref) !== handle || handle.adapterId !== adapterId || cloud.guard(handle))
        return { ok: false, models: [] };
      return catalog;
    } catch (_) { return { ok: false, models: [] }; }
  });
  ipcMain.handle('pi-session-select-agent', async (event, ref, agentId, rawSelection) => {
    try {
      const handle = await current(event, ref);
      const selection = typeof rawSelection?.modelName === 'string' ? { modelName: rawSelection.modelName } : {};
      if (typeof rawSelection?.modelProviderId === 'string') selection.modelProviderId = rawSelection.modelProviderId;
      if (typeof rawSelection?.reasoningEffort === 'string') selection.reasoningEffort = rawSelection.reasoningEffort;
      if (typeof rawSelection?.thinkingLevel === 'string') selection.thinkingLevel = rawSelection.thinkingLevel;
      const remote = cloud.guard(handle);
      if (agentId === 'freehand' && handle.adapterId !== agentId) {
        if (process.platform === 'win32') throw Error('FreeHand 仅支持 macOS 和 Linux');
        const snapshot = handle.snapshot();
        if (remote || handle.taskRef || snapshot.taskIds?.length || snapshot.intent === 'goal')
          throw Error('FreeHand 仅支持本机普通对话');
        if ((snapshot.nextAccessPolicy || snapshot.accessPolicy)?.mode !== 'full')
          throw Error('FreeHand 需要完全访问，请先确认本次会话权限');
        if (await confirmFullAccess(BrowserWindow.fromWebContents(event.sender)) !== true)
          return { ok: false, cancelled: true, reason: '已取消完全访问' };
        if (await current(event, ref) !== handle || cloud.guard(handle))
          throw Error('会话归属已变化，请重新打开');
      }
      const name = selection.modelName?.trim() || '';
      if (remote && (name.startsWith('local:') || name.startsWith(require('../../core/model-choice').VENDOR_PREFIX) || require('../../core/model-choice').imageChoice(name)?.name.trim().startsWith('local:')))
        throw Error('云端暂不支持本地模型，请选择云端可用模型');
      const result = remote ? await cloud.selectExecution(handle, { agentId, ...selection })
        : await handle.selectAgent(String(agentId || ''), { ...selection, identity: await identityOf(app),
          validate: async () => {
            if (await current(event, ref) !== handle || cloud.guard(handle)) throw Error('会话归属已变化，请重新打开');
          } });
      if (result?.ok) publish(handle, { kind: 'runtime-changed' }, handle.snapshot());
      return result;
    } catch (error) { return { ok: false, reason: String(error.message || error) }; }
  });
  ipcMain.handle('pi-session-conversation-runtimes', async (event, ref, options) => {
    try {
      const handle = await current(event, ref);
      if (cloud.guard(handle)) return cloud.executionRuntimes(handle);
      if (typeof session.availableRuntimes === 'function') return await session.availableRuntimes(app, options || {});
      const catalog = session.runtimes();
      return { ok: true, runtimes: catalog,
        availableRuntimes: catalog.filter(row => row && row.id === 'pi'),
        missing: catalog.filter(row => row && row.id !== 'pi') };
    } catch (error) { return { ok: false, reason: String(error.message || error) }; }
  });
  ipcMain.handle('pi-session-select-model', async (event, ref, name, providerId) => {
    try {
      const handle = await current(event, ref);
      if (cloud.guard(handle)) {
        if (String(name || '').trim().startsWith(require('../../core/model-choice').VENDOR_PREFIX))
          return { ok: false, reason: '请选择云端可用模型' };
        return await cloud.selectExecution(handle, { modelName: name, providerId });
      }
      if (typeof handle.selectModel !== 'function') return { ok: false, reason: '当前会话暂不支持切换模型，请更新客户端后重试' };
      return await handle.selectModel(name, providerId);
    } catch (error) { return { ok: false, reason: String(error.message || error) }; }
  });
  ipcMain.handle('pi-session-set-thinking', async (event, ref, value) => {
    // Preserve Pi's boolean contract; native effort strings require the same
    // trusted account and local-runtime checks as model and Agent selection.
    if (typeof value !== 'string') {
      const handle = session.get(ref);
      return !handle || typeof handle.setThinkingMode !== 'function'
        ? { ok: false, reason: '当前会话暂不支持思考模式' } : handle.setThinkingMode(Boolean(value));
    }
    try {
      const handle = await current(event, ref);
      const spec = require('../agent-runtime/runtime-catalog').runtime(handle.adapterId);
      if (cloud.guard(handle) || (!['pi', 'codex'].includes(handle.adapterId) && !spec?.vendorModels && !spec?.managedReasoning?.length) ||
          typeof handle.setThinkingLevel !== 'function')
        return { ok: false, reason: '当前会话暂不支持调整推理强度' };
      return await handle.setThinkingLevel(value);
    } catch (error) { return { ok: false, reason: String(error.message || error) }; }
  });
  return { current };
}
module.exports = { install };
