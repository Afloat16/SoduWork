'use strict';

const origins = require('./app-origin.cjs');
const access = require('./history-access');
const { isLocalIdentity } = require('./shared-history.cjs');
function create({ app, session, identityOf, preview, history, accountHistory, reattach,
  entry = require('../app-conversation-entry.cjs'), trusted = require('../access-control/preferences').isTrusted }) {
  async function context() {
    const captured = access.actor(app), identity = await identityOf(app);
    access.assertCurrent(app, captured, identity);
    const scope = origins.owner(identity);
    const assertCurrent = () => {
      access.assertCurrent(app, captured);
      const current = origins.owner(access.actor(app).identity);
      if (current.owner !== scope.owner || current.hub !== scope.hub) throw Error('账号或服务已变化，请重新打开会话');
    };
    assertCurrent();
    return { identity, assertCurrent };
  }
  async function remember(handle, sender, identity) {
    const origin = preview.appConversationOrigin(sender);
    if (!origin || !handle?.sessionId) return;
    const captured = access.actor(app, identity), scope = origins.owner(identity);
    const assertCurrent = () => {
      access.assertCurrent(app, captured);
      const current = origins.owner(access.actor(app).identity);
      if (current.owner !== scope.owner || current.hub !== scope.hub) throw Error('账号或服务已变化，请重新打开会话');
      const active = preview.appConversationOrigin(sender);
      if (!active || ['pluginId', 'contributionId', 'origin'].some(key => active[key] !== origin[key]))
        throw Error('应用入口已变化，请重新打开会话');
    };
    await entry.resolve({ app, identityOf }, origin, assertCurrent);
    assertCurrent();
    origins.bind(app, handle.sessionId, identity, origin);
  }
  async function navigate(event, id) {
    if (!trusted(event)) throw Error('请在 SoduWork 主窗口中打开会话');
    if (typeof id !== 'string' || !id || id.length > 512) throw Error('会话标识无效');
    if (id.startsWith('rq-view-')) throw Error('请切回原账号打开需求会话');
    const fromDirectory = accountHistory?.isAccountConversation?.(id);
    const ordinary = { ok: true, handled: false };
    if (!fromDirectory && !origins.hasBindings(app)) return ordinary;
    const indexed = await history?.store?.get(id);
    const local = isLocalIdentity(indexed, id);
    // The index resolves project aliases without opening an archive. Leave a
    // non-application row to the history reader that owns its access policy.
    if (local && !origins.exists(app, indexed.id)) return ordinary;
    let row = await history?.resolve(id);
    if (!isLocalIdentity(row, id)) row = null;
    if (!row && local) {
      // Never resurrect a filtered application through an older live handle.
      throw Error('无法确认这条会话属于当前账号或服务，请切回原连接');
    }
    const accountAlias = !row && fromDirectory;
    if (!accountAlias && !origins.exists(app, row?.id || id)) return ordinary;
    // Open a shared transcript without launching the creator's application.
    if (row && access.assertDeviceReadable(app, row.id, access.actor(app), row)?.sharedOnDevice) return ordinary;
    const { identity, assertCurrent } = await context();
    if (accountAlias) {
      // row() returns an authenticated Hub directory item, not a history
      // projection. Only its verified native source can grant execution access.
      const item = await accountHistory.row(id);
      assertCurrent();
      if (item?.deleted) throw Object.assign(Error('这个会话已经删除'), { code: 'ACCOUNT_CONVERSATION_DELETED' });
      row = await require('./account-native-source.cjs').resolve({ app, session, item, identity });
      assertCurrent();
    }
    const canonical = row?.id || id;
    const origin = origins.read(app, canonical, identity);
    if (!origin) return { ok: true, handled: false };
    const live = session.findBySessionId(canonical);
    row ||= live?.historyRow?.() || await session.archivedConversation?.(app, canonical, { nativeOnly: true });
    // localReplica marks every durable index row, including executable native
    // archives. Only cached copies are passive transcripts, never app runtimes.
    if (!row || row.deleted || row.cached) throw Error('原应用会话不可用，请从原应用打开');
    access.assertOwner(app, canonical, access.actor(app, identity), row);
    assertCurrent();
    const current = preview.appConversationOrigin(event.sender);
    if (current && ['pluginId', 'contributionId', 'origin'].every(key => current[key] === origin[key]))
      return { ok: true, handled: false };
    const recheckIndex = async () => {
      if (history?.store) {
        const indexed = await history.store.get(canonical);
        if (isLocalIdentity(indexed, canonical)) {
          const fresh = await history.resolve(canonical);
          if (!fresh || fresh.deleted || fresh.cached)
            throw Error('无法确认这条会话属于当前账号或服务，请切回原连接');
          access.assertOwner(app, canonical, access.actor(app, identity), fresh);
        }
      }
      assertCurrent();
    };
    const payload = await entry.resolve({ app, identityOf }, origin, assertCurrent);
    await recheckIndex();
    await preview.openAppConversation(event, origin, canonical, payload, assertCurrent, async sender => {
      await recheckIndex();
      const destination = preview.appConversationOrigin(sender);
      if (!destination || ['pluginId', 'contributionId', 'origin'].some(key => destination[key] !== origin[key]))
        throw Error('原应用入口已变化，请重新打开');
      const retained = session.findBySessionId(canonical);
      if (retained) {
        access.assertOwner(app, canonical, access.actor(app, identity), retained.historyRow?.() || row);
        reattach?.(retained, sender, origin);
      }
    });
    assertCurrent();
    return { ok: true, handled: true, sessionId: canonical };
  }
  return { remember, navigate };
}
module.exports = { create };
