'use strict';

// Account-filtered projections of the durable device index. The index retains
// other accounts and unknown archives; none of their metadata leaves this view.
const access = require('./history-access');
const legacyDevices = require('./legacy-history-devices.cjs');
const { assertNoLinks } = require('../plugin-resources');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const snapshots = require('./metadata-snapshot.cjs');
const partitions = require('./requirement-partitions.cjs');
const { automaticAccountCache } = require('./history-cache-policy.cjs');
const OWNER_DIRECTORIES = new Set(['session-memory-bindings', 'requirement-session-context',
  'conversation-runtime-segments', 'conversation-history-owners']);
async function ownerStamp(app) {
  const hash = crypto.createHash('sha256'), entries = []; let inspected = 0;
  for (const name of [...OWNER_DIRECTORIES, 'acceptance-session-context', 'conversation-handoffs',
    'conversation-tasks', 'conversation-work-cards', 'requirement-chat-partitions']) {
    const folder = path.join(app.getPath('userData'), name);
    let files;
    try {
      assertNoLinks(app.getPath('userData'), folder);
      files = fs.readdirSync(folder).sort();
    } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const file of files) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
      const full = path.join(folder, file);
      if (name === 'conversation-work-cards') {
        const snapshot = require('./work-conversation-cards').protectionSnapshot(app, full);
        hash.update(name + '/' + file + ':' + snapshot.revision + '\n');
        entries.push({ name, file, value: snapshot.summary });
      } else if (name === 'conversation-runtime-segments') {
        const segments = require('./runtime-segments');
        const snapshot = segments.snapshot(app, full, true);
        if (!snapshot.record) continue;
        hash.update(name + '/' + file + ':' + snapshot.revision + '\n');
        entries.push({ name, file, value: segments.manifestIdentity(snapshot.record) });
      } else {
        let snapshot;
        const maxBytes = name === 'requirement-chat-partitions' ? partitions.MAX_BYTES : snapshots.MAX_BYTES;
        try { snapshot = snapshots.read(app.getPath('userData'), full, { maxBytes }); }
        catch (_) {
          // These filenames identify a single session. Keep an unparseable entry
          // so that session and its aliases fail closed until its metadata recovers.
          snapshot = { revision: 'unreadable', bytes: Buffer.alloc(0) };
        }
        hash.update(name + '/' + file + ':' + snapshot.revision + '\n');
        // Parse ownership from exactly the bytes that produced the stamp.
        // Other metadata types invalidate the view but retain their own rules.
        entries.push({ name, file, bytes: snapshot.bytes });
      }
      if (++inspected % 100 === 0) await new Promise(resolve => setImmediate(resolve));
    }
  }
  return { stamp: hash.digest('hex'), entries };
}
async function ownerEvidence(app, entries) {
  const records = new Map(); let count = 0;
  for (const entry of entries) {
    if (!OWNER_DIRECTORIES.has(entry.name)) continue;
    const id = entry.file.slice(0, -5);
    if (!records.has(id)) records.set(id, { records: [], legacy: null });
    let value;
    try {
      value = entry.value || JSON.parse(entry.bytes.toString('utf8'));
    } catch (_) { value = { owner: '' }; }
    if (entry.name === 'conversation-history-owners') records.get(id).legacy = value;
    else records.get(id).records.push(value || { owner: '' });
    if (++count % 100 === 0) await new Promise(resolve => setImmediate(resolve));
  }
  return id => records.get(crypto.createHash('sha256').update(String(id)).digest('hex')) || { records: [], legacy: null };
}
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
  let selected, epoch = 0, cached, flight, publishedRevision = -1;
  let deviceSelection, deviceEpoch = 0;
  const sameDevice = (left, right) => left && left.connectionEpoch === right.connectionEpoch && left.readScope === right.readScope &&
    left.identity?.hub === right.identity?.hub && left.identity?.clientId === right.identity?.clientId;
  function actor() {
    const captured = actorOf();
    if (!sameDevice(deviceSelection, captured)) { deviceSelection = captured; deviceEpoch++; }
    const key = JSON.stringify([captured.readScope, captured.epoch]);
    if (key !== selected) { selected = key; epoch++; cached = null; flight = null; }
    return { ...captured, historyEpoch: epoch, deviceEpoch };
  }
  function guard(captured) {
    const current = actor();
    if (current.historyEpoch !== captured.historyEpoch || current.readScope !== captured.readScope ||
        current.epoch !== captured.epoch) throw Error('账号或服务已切换，请重新读取会话');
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
  function readable(row, captured) {
    if (automaticAccountCache(row) || !partitions.filter(app, captured)(row)) return false;
    try { access.assertDeviceReadable(app, row.id, captured, row); return true; }
    catch (_) { return false; }
  }
  const currentEnrollment = (captured, owners) => legacyDevices.owners(app, captured) === owners &&
    (!owners?.size || legacyDevices.verified(app, captured, [...owners]));
  async function catalog(captured, refresh = false, retry = false) {
    guard(captured);
    if (flight && !refresh) return flight;
    const previous = cached;
    const job = (async () => {
      const oldEnrollment = legacyDevices.owners(app, captured);
      await legacyDevices.prepare(app, captured, store, refresh || !currentEnrollment(captured, oldEnrollment));
      const enrollmentOwners = legacyDevices.owners(app, captured);
      guard(captured);
      let source = await store.catalog(refresh ? undefined : previous?.sourceRevision, true);
      guard(captured);
      const { stamp, entries } = await ownerStamp(app); guard(captured);
      if (!source.items && cached?.sourceRevision >= source.revision &&
          cached.stamp === stamp && cached.enrollmentOwners === enrollmentOwners) {
        // Every caller rechecks this content stamp after its own awaited read.
        return cached;
      }
      if (!source.items) source = await store.catalog(undefined, true);
      const checked = { ...captured, ownership: await ownerEvidence(app, entries) };
      const canRead = access.catalogChecker(app, checked, entries);
      const visible = partitions.filter(app, captured, entries);
      const items = [], allowed = new Set(), origins = [];
      for (let index = 0; index < source.items.length; index++) {
        const item = source.items[index];
        if (!item.ownership?.automaticAccountCache && visible(item) && canRead({ ...item.ownership, historyAliasIds: item.historyAliasIds })) {
          const { ownership, ...publicItem } = item;
          publicItem.originIds = [];
          items.push(publicItem); allowed.add(item.id);
          origins.push({ item: publicItem, ownership });
        }
        if (index % 100 === 99) { await new Promise(resolve => setImmediate(resolve)); guard(captured); }
      }
      const claimed = new Set(items.flatMap(item => [item.id, ...item.historyAliasIds]));
      origins.sort((left, right) => right.ownership.at - left.ownership.at || right.item.id.localeCompare(left.item.id));
      for (const { item, ownership } of origins) for (const id of [ownership.source?.id, ownership.source?.conversationId, ownership.sourceSessionId]) {
        if (typeof id !== 'string' || !id || id.length > 512 || /[\x00-\x1f]/.test(id) || claimed.has(id)) continue;
        claimed.add(id); item.originIds.push(id);
      }
      guard(captured);
      const latest = await ownerStamp(app); guard(captured);
      if (latest.stamp !== stamp || !currentEnrollment(captured, enrollmentOwners) ||
          cached?.sourceRevision > source.revision) {
        if (retry) throw Error('会话归属正在变化，请刷新后重试');
        return catalog(captured, true, true);
      }
      publishedRevision = Math.max(source.revision, publishedRevision + 1);
      return cached = { workspace: source.workspace + ':' + (captured.readScope || 'signed-out'),
        sourceRevision: source.revision, stamp, enrollmentOwners, revision: publishedRevision, items, allowed };
    })();
    flight = job;
    try { return await job; } finally { if (flight === job) flight = null; }
  }
  async function assertCatalogCurrent(captured, view) {
    const latest = await ownerStamp(app); guard(captured);
    if (latest.stamp !== view.stamp || !currentEnrollment(captured, view.enrollmentOwners))
      throw Error('会话归属已变化，请刷新后重试');
  }
  async function page(options = {}, captured = actor()) {
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw Error('Invalid history page size');
    if (options.catalogRevision !== undefined && (!Number.isSafeInteger(options.catalogRevision) || options.catalogRevision < 0))
      throw Error('Invalid catalog revision');
    const view = await catalog(captured, options.refresh === true);
    if (options.workspace !== undefined && options.workspace !== view.workspace)
      throw Object.assign(Error('Local history workspace changed'), { code: 'LOCAL_HISTORY_WORKSPACE_CHANGED' });
    const chats = []; let after = options.after, more = false;
    do {
      const batch = await store.list({ after, limit: Math.min(200, limit + 1 - chats.length), archived: options.archived === true });
      guard(captured);
      for (const row of batch.items) {
        if (!view.allowed.has(row.id)) continue;
        while (!pageBudget.takePageCheck()) {
          await pageBudget.yieldPageChecks();
          guard(captured);
        }
        if (readable(row, captured)) chats.push(row);
      }
      after = batch.next; more = !!after;
    } while (after && chats.length <= limit);
    const overflow = chats.length > limit;
    if (overflow) chats.length = limit;
    const last = chats.at(-1);
    await assertCatalogCurrent(captured, view);
    return { ok: true, chats, next: (overflow || more) && last ? { at: last.replicaUpdatedAt, id: last.id } : null,
      localCatalog: { workspace: view.workspace, revision: view.revision,
        ...(options.catalogRevision === view.revision && options.workspace === view.workspace ? {} : { items: view.items }) } };
  }
  async function list(options = {}, captured = actor()) {
    const result = await page(options, captured);
    return { items: result.chats, next: result.next };
  }
  async function directory(after, limit, captured = actor()) {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      throw Error('Invalid local history cursor or page size');
    const view = await catalog(captured), items = []; let cursor = after, hasMore;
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
    await assertCatalogCurrent(captured, view);
    return { items, cursor, hasMore, workspace: view.workspace };
  }
  async function lifecycleRows(captured = actor()) {
    const view = await catalog(captured), rows = await store.lifecycleRows();
    await assertCatalogCurrent(captured, view); return rows.filter(row => view.allowed.has(row.id));
  }
  return { actor, guard, captureActor, readable, page, list, directory, lifecycleRows };
}
module.exports = { create, createPageBudget };
