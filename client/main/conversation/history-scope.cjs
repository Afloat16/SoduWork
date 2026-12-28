'use strict';

// Desktop catalogs combine shared local history with the viewer's authorized
// Hub records. A change of viewer invalidates pages that may contain both.
const access = require('./history-access');
const catalogPolicy = require('./history-catalog-policy.cjs');
const catalogIndex = require('./history-catalog-index.cjs');

// Concurrent SQLite replies from different windows can arrive in one event-loop turn.
// The synchronous check budget belongs to the service, regardless of the page's viewer.
function createPageBudget() {
  let pageChecks = 0, pageDeadline = 0, nextTurn;
  function takePageCheck() {
    const now = performance.now();
    if (!pageChecks) pageDeadline = now + 8;
    if (pageChecks >= 32 || now >= pageDeadline) return false;
    pageChecks++;
    return true;
  }
  function yieldPageChecks() {
    return nextTurn ||= new Promise(resolve => setImmediate(() => {
      pageChecks = 0; nextTurn = null; resolve();
    }));
  }
  return { takePageCheck, yieldPageChecks };
}
function create({ app, store, identityOf, actorOf = () => access.actor(app, identityOf()), pageBudget = createPageBudget() }) {
  const policy = catalogPolicy.create(app);
  const index = catalogIndex.create({ store, policy, guard });
  let selected, epoch = 0, deviceSelection, deviceEpoch = 0;
  const sameDevice = (left, right) => left && left.connectionEpoch === right.connectionEpoch && left.readScope === right.readScope &&
    left.identity?.hub === right.identity?.hub && left.identity?.clientId === right.identity?.clientId;
  function actor() {
    const captured = actorOf();
    if (!sameDevice(deviceSelection, captured)) { deviceSelection = captured; deviceEpoch++; }
    const key = JSON.stringify([captured.readScope, captured.epoch]);
    if (key !== selected) {
      selected = key; epoch++; index.invalidateViewer();
    }
    return { ...captured, historyEpoch: epoch, deviceEpoch };
  }
  function guard(captured) {
    const current = actor();
    if (current.historyEpoch !== captured.historyEpoch || current.readScope !== captured.readScope ||
        current.epoch !== captured.epoch)
      throw Object.assign(Error('账号或服务已切换，请重新读取会话'), { code: 'HISTORY_SCOPE_CHANGED' });
    return current;
  }
  // Protected reads continue to use guard(). A device-owned write may finish
  // offline when the same enrolled connection retains its authenticated owner.
  function captureActor(captured, ordinary) {
    const current = actor();
    if (current.deviceEpoch !== captured.deviceEpoch || !sameDevice(current, captured) ||
        (current.historyEpoch !== captured.historyEpoch || current.epoch !== captured.epoch) &&
        !(current.readScope && ordinary())) throw Error('账号或服务已切换，请重新读取会话');
    return current;
  }
  // Retry once if another write or refresh superseded this read.
  function superseded(captured, view, confirmed, retry) {
    guard(captured);
    if (confirmed && index.current === view) return false;
    if (retry) throw Error('会话归属正在变化，请刷新后重试');
    return true;
  }
  async function page(options = {}, captured = actor(), retry = false) {
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw Error('Invalid history page size');
    if (options.catalogRevision !== undefined && (!Number.isSafeInteger(options.catalogRevision) || options.catalogRevision < 0))
      throw Error('Invalid catalog revision');
    // For a continuation page, defer the inventory check until after the live
    // row checks. A changed view discards the whole result before publication.
    guard(captured);
    const cached = index.current;
    const warm = !retry && !options.refresh && cached &&
      options.catalogRevision === cached.revision && options.workspace === cached.workspace;
    const view = warm ? cached : await index.catalog(captured, options.refresh === true);
    if (options.workspace !== undefined && options.workspace !== view.workspace)
      throw Object.assign(Error('Local history workspace changed'), { code: 'LOCAL_HISTORY_WORKSPACE_CHANGED' });
    const chats = []; let after = options.after, more = false;
    do {
      const batch = await store.list({ after, limit: Math.min(200, limit + 1 - chats.length), archived: options.archived === true });
      guard(captured);
      // Reserve each row against the shared budget, then scan native aliases
      // once for up to four rows. No metadata snapshot survives a yield.
      const pending = [];
      function checkPending() {
        if (!pending.length) return;
        const visible = policy.readableSet(pending, captured);
        for (const row of pending) if (visible.has(row)) chats.push(row);
        pending.length = 0;
      }
      for (const row of batch.items) {
        if (!view.allowed.has(row.id)) continue;
        // A projection requires its own logical-ID check. Keep the deadline
        // check between that scan and the next ordinary group.
        const projected = row.sessionId && row.sessionId !== row.id;
        if (projected) checkPending();
        while (!pageBudget.takePageCheck()) {
          checkPending();
          await pageBudget.yieldPageChecks();
          guard(captured);
        }
        pending.push(row);
        if (projected || pending.length === 4) checkPending();
      }
      checkPending();
      after = batch.next; more = !!after;
    } while (after && chats.length <= limit);
    const overflow = chats.length > limit;
    if (overflow) chats.length = limit;
    const last = chats.at(-1);
    const confirmed = await index.confirmRead(captured, view, warm);
    if (superseded(captured, view, confirmed, retry)) return page({ ...options, refresh: false }, captured, true);
    return { ok: true, chats, next: (overflow || more) && last ? { at: last.replicaUpdatedAt, id: last.id } : null,
      localCatalog: { workspace: view.workspace, revision: view.revision,
        ...(options.catalogRevision === view.revision && options.workspace === view.workspace ? {} : { items: view.items }) } };
  }
  async function list(options = {}, captured = actor()) {
    const result = await page(options, captured);
    return { items: result.chats, next: result.next };
  }
  async function directory(after, limit, captured = actor(), retry = false) {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      throw Error('Invalid local history cursor or page size');
    const view = await index.catalog(captured), items = []; let cursor = after, hasMore;
    do {
      const batch = await store.directory(cursor, Math.min(200, limit - items.length));
      guard(captured);
      if (batch.hasMore && batch.cursor <= cursor) throw Error('Local history cursor did not advance');
      items.push(...batch.items.filter(row => {
        if (!view.allowed.has(row.id)) return false;
        try { access.assertReadable(app, row.id, captured, row); return true; }
        catch (_) { return false; }
      }));
      cursor = batch.cursor; hasMore = batch.hasMore;
    } while (hasMore && items.length < limit);
    const confirmed = await index.confirmRead(captured, view);
    if (superseded(captured, view, confirmed, retry)) return directory(after, limit, captured, true);
    return { items, cursor, hasMore, workspace: view.workspace };
  }
  async function lifecycleRows(captured = actor(), retry = false) {
    const view = await index.catalog(captured), rows = await store.lifecycleRows();
    const confirmed = await index.confirmRead(captured, view);
    if (superseded(captured, view, confirmed, retry)) return lifecycleRows(captured, true);
    return rows.filter(row => view.allowed.has(row.id));
  }
  return { actor, guard, captureActor, readable: policy.readable, readableSet: policy.readableSet, page, list, directory, lifecycleRows };
}
module.exports = { create, createPageBudget };
