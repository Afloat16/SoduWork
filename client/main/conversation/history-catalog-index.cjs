'use strict';

// Apply a bounded SQLite delta to a new array. Match SQLite's BINARY ordering
// even for non-BMP identifiers, and leave any in-flight pages untouched.
function mergeCatalog(previous, changes) {
  const rows = previous.slice();
  for (const item of changes) {
    let lo = 0, hi = rows.length;
    const id = Buffer.from(item.id);
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (Buffer.compare(Buffer.from(rows[mid].id), id) < 0) lo = mid + 1;
      else hi = mid;
    }
    if (rows[lo]?.id === item.id) rows[lo] = item;
    else rows.splice(lo, 0, item);
  }
  return rows;
}

// Only authorized copies can inherit legacy sidebar placement. Native aliases
// win, and a newer tombstone prevents an older copy from claiming the origin.
function assignOrigins(items, origins) {
  if (!origins.length) return;
  const claimed = new Set();
  for (const item of items) {
    claimed.add(item.id);
    for (const id of item.historyAliasIds) claimed.add(id);
  }
  origins.sort((left, right) => right.at - left.at || right.item.id.localeCompare(left.item.id));
  for (const { item, source, sourceSessionId } of origins) {
    for (const id of [source?.id, source?.conversationId, sourceSessionId]) {
      if (typeof id !== 'string' || !id || id.length > 512 || /[\x00-\x1f]/.test(id) || claimed.has(id)) continue;
      claimed.add(id);
      item.originIds.push(id);
    }
  }
}

// A scope owns one index. The policy supplies visibility from a single
// metadata snapshot, and guard fences results when the viewer changes.
function create({ store, policy, guard, incremental = process.env.SODUWORK_DISABLE_HISTORY_CATALOG_INDEX !== '1' }) {
  // Only this index can mark an entry as already verified by its policy.
  const verifiedDevice = Symbol('verifiedDevice');
  let cached, flight, inventory, publishedRevision = -1, requestSequence = 0;

  function invalidateViewer() {
    cached = null;
    flight = null;
    // Only verified device membership survives a viewer change. The private
    // rows in the index are unfiltered inputs, never cached viewer decisions.
    if (!incremental) inventory = null;
  }

  async function catalog(captured, refresh = false, retry = false) {
    guard(captured);
    if (flight && !refresh) return flight;
    const previous = refresh ? null : inventory;
    let ticket = ++requestSequence;
    const job = (async () => {
      // External writes can change aliases without advancing the operation log.
      const base = { workspace: previous?.workspace, dataVersion: previous?.dataVersion, incremental };
      let source = await store.catalog(previous?.revision, true, base);
      guard(captured);
      const { stamp, entries } = await policy.snapshot(); guard(captured);
      const compatible = previous && previous.workspace === source.workspace && previous.stamp === stamp &&
        previous.dataVersion === source.dataVersion && previous.revision <= source.revision;
      if (compatible && inventory === previous && cached && !source.items && previous.revision === source.revision) return cached;
      // A metadata change can affect any alias, including native parents.
      // Rebuild from the authoritative store before publishing a replacement.
      if (!source.items && (!compatible || !previous.rows || previous.revision !== source.revision && !source.changes?.length)) {
        // The new SQLite read can be newer than a concurrent full refresh.
        ticket = ++requestSequence;
        source = await store.catalog(undefined, true, {});
        guard(captured);
      }
      const rows = source.items?.slice() || mergeCatalog(previous.rows, source.changes || []);
      const classify = await policy.checker(captured, entries);
      const items = [], allowed = new Set(), origins = [];
      for (let index = 0; index < rows.length; index++) {
        const item = rows[index], { ownership, historyAliasIds, id, archived, deleted } = item;
        const scope = item[verifiedDevice] ? 'device' : classify(item);
        if (scope === 'device' || scope === 'account') {
          // Do not expose a mutable reference to the index to page consumers.
          const publicItem = { id, historyAliasIds: historyAliasIds.slice(), originIds: [], archived, deleted };
          items.push(publicItem); allowed.add(id);
          if (scope === 'device') {
            if (!item[verifiedDevice]) rows[index] = { id, historyAliasIds, archived, deleted, [verifiedDevice]: true };
          } else if (ownership.source || ownership.sourceSessionId) {
            const { source, sourceSessionId, at } = ownership;
            origins.push({ item: publicItem, source, sourceSessionId, at });
          }
        }
        if (index % 100 === 99) { await new Promise(resolve => setImmediate(resolve)); guard(captured); }
      }
      assignOrigins(items, origins);
      guard(captured);
      const latest = await policy.snapshot({ stampOnly: true }); guard(captured);
      // A later request may already have published a different snapshot at
      // the same revision (for example, after an external rewrite).
      if (inventory?.ticket > ticket && cached?.stamp === latest.stamp) return cached;
      if (latest.stamp !== stamp || inventory?.ticket > ticket) {
        if (retry) throw Error('会话归属正在变化，请刷新后重试');
        return catalog(captured, true, true);
      }
      inventory = { ticket, workspace: source.workspace, dataVersion: source.dataVersion,
        revision: source.revision, stamp, rows: incremental ? rows : null };
      publishedRevision = Math.max(source.revision, publishedRevision + 1);
      return cached = { workspace: source.workspace + ':' + (captured.readScope || 'signed-out'),
        stamp, revision: publishedRevision, items, allowed };
    })();
    flight = job;
    try { return await job; } finally { if (flight === job) flight = null; }
  }
  async function confirmRead(captured, view, warm = false) {
    if (warm) {
      // A concurrent flight may have sampled metadata before this page read.
      const joined = !!flight;
      const current = await catalog(captured);
      guard(captured);
      if (current !== view) return false;
      if (!joined) return true;
    }
    if (cached !== view) return false;
    // A write can finish without refreshing this index. Check both the local
    // operation log and external SQLite commits before publishing the rows.
    const version = await store.catalogVersion();
    guard(captured);
    if (cached !== view || inventory.workspace !== version.workspace ||
        inventory.revision !== version.revision || inventory.dataVersion !== version.dataVersion) return false;
    // Sidecars can change while the worker is busy. Check them last.
    const latest = await policy.snapshot({ stampOnly: true }); guard(captured);
    if (latest.stamp !== view.stamp)
      throw Error('会话归属已变化，请刷新后重试');
    return cached === view;
  }

  return { invalidateViewer, catalog, confirmRead, get current() { return cached; } };
}

module.exports = { create, assignOrigins };
