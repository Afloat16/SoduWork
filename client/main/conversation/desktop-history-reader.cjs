'use strict';

// A desktop reading view is never entered in the runtime session registry.
// Its reference can only page this local transcript or release the view.
const { randomUUID } = require('node:crypto');
const titles = require('./titles');
const origins = require('./app-origin.cjs');
const { create: createView } = require('./local-history-view.cjs');
const { automaticAccountCache } = require('./history-cache-policy.cjs');
const { assignOrigins } = require('./history-catalog-index.cjs');
const { readLabels } = require('./desktop-history-labels.cjs');
const { visibleDeviceBranch } = require('./requirement-partitions.cjs');
const { conversationTranscriptMessages } = require('./conversation-transcript.cjs');

const compare = (a, b) => b.replicaUpdatedAt - a.replicaUpdatedAt || Buffer.compare(Buffer.from(b.id), Buffer.from(a.id));
const activeStates = new Set(['starting', 'streaming', 'running', 'queued', 'waiting', 'waiting-user', 'compacting']);
const fields = ['id', 'title', 'at', 'count', 'adapterId', 'displayName', 'state', 'status', 'live', 'workOnly',
  'archived', 'archivedAt', 'replicaRevision', 'replicaUpdatedAt', 'revision', 'titleUpdatedAt', 'customTitle',
  'createdAt', 'modelName', 'modelLabel', 'workspaceName', 'readOnly', 'taskSession', 'acceptanceSession'];

async function summary(app, row, isApp) {
  const entry = { localReplica: true, deviceHistory: !isApp(row.id),
    cloud: false, locationMode: 'local', location: 'local', historyAliasIds: row.historyAliasIds || [] };
  for (const key of fields) {
    const value = row[key];
    if (['string', 'number', 'boolean'].includes(typeof value)) entry[key] = value;
  }
  const { merge } = require('./used-harnesses');
  if (Array.isArray(row.usedHarnesses)) entry.usedHarnesses = merge(row.usedHarnesses);
  if (entry.deviceHistory && row.workOnly && !row.live && !row.nativeSessionStarted && !(row.count > 0)) {
    const selected = await require('./work-conversation-cards').localDraftAdapter(app, row.id);
    entry.draftAdapterId = merge([selected || row.draftAdapterId])[0] || '';
  }
  return titles.decorate(app, entry);
}

// Downloaded copies are still supplied by the existing scoped reader. Never
// send their private catalog metadata to a renderer, including on account changes.
function addCopies(app, result, options) {
  const { accountRows, ...page } = result;
  if (!accountRows?.length || options.viewer?.user === '') return page;
  const access = require('./history-access');
  const actor = access.actor(app);
  if (!actor.readScope) return page;
  if (options.viewer) {
    try { access.assertHistoryViewer(actor, options.viewer); } catch { return page; }
  }
  const policy = require('./history-catalog-policy.cjs').create(app);
  const copies = accountRows.filter(row => !automaticAccountCache(row) && policy.readable(row, actor));
  if (page.localCatalog.items) {
    const origins = [];
    for (const { id, archived, deleted, historyAliasIds, source, sourceSessionId, replicaUpdatedAt } of copies) {
      const item = { id, archived, deleted, historyAliasIds, originIds: [] };
      page.localCatalog.items.push(item);
      if (source || sourceSessionId) origins.push({ item, source, sourceSessionId, at: replicaUpdatedAt });
    }
    assignOrigins(page.localCatalog.items, origins);
  }
  const after = options.after && { replicaUpdatedAt: options.after.at, id: options.after.id };
  const remote = copies.filter(row => !row.deleted && !!row.archived === !!options.archived && (!after || compare(row, after) > 0));
  if (!remote.length) return page;
  const { visibleHistory } = require('./work-conversation-cards');
  const entries = visibleHistory(app, remote, actor.identity, true, actor).map(row => {
    const displayCloudSourceId = require('./shared-history.cjs').cloudCacheSourceId(row, actor.identity);
    return titles.decorate(app, { ...row, deviceHistory: false, ...(displayCloudSourceId ? { displayCloudSourceId } : {}) });
  });
  const rows = [...page.chats, ...entries].sort(compare);
  page.chats = rows.slice(0, options.limit ?? 50);
  const last = page.chats.at(-1);
  if (last && (page.next || rows.length > page.chats.length)) page.next = { at: last.replicaUpdatedAt, id: last.id };
  return page;
}

// Only a title survived migration. Look up this session with file readers,
// never the process bridge. A mixed archive must not dispatch Runner RPC.
async function readDesktopArchive(app, row, guard, native = require('./device-history-native.cjs')) {
  if (row.adapterId && row.adapterId !== 'pi')
    return require('./oversized-runner-history.cjs').readDesktopMessages(app, row, guard);
  const data = await native.read({ app, row, guard, session: require('../pi-session/session'),
    runtime: { rpc: async () => ({ ok: false }) } });
  guard();
  return conversationTranscriptMessages(data.snapshot.messages);
}

function create({ app, session, store, trusted = require('../access-control/preferences').isTrusted,
  cards = require('./work-conversation-cards').readLocalHistory, native }) {
  const profile = app.getPath('userData');
  const cache = new Map(), windows = new WeakMap();
  const maxBytes = 8 * 1024 * 1024;
  let bytes = 0, foreground = 0, pending = [], warming = false;
  function check(event) {
    if (!trusted(event) || profile !== app.getPath('userData')) throw Error('本机历史仅可在当前桌面工作区读取');
  }
  function drop(id) {
    const previous = cache.get(id);
    if (previous) { bytes -= previous.size; cache.delete(id); }
  }
  function remember(page) {
    if (!page?.pageRevision || !page.total || page.source === 'missing') return;
    const id = page.row.id;
    // Never retain identity, operation grants or native archive paths in this cache.
    const { row, ...body } = page;
    const size = Buffer.byteLength(JSON.stringify(body));
    drop(id);
    if (size > maxBytes) return;
    while (cache.size >= 8 || bytes + size > maxBytes) drop(cache.keys().next().value);
    cache.set(id, { body, size }); bytes += size;
  }
  async function read(id, options = {}) {
    const initial = (options.before === undefined || options.before === null) && (options.limit ?? 40) === 40;
    const previous = initial && cache.get(id);
    const page = await store.localHistoryWindow(id, { ...options, ...(previous ? { ifRevision: previous.body.pageRevision } : {}) });
    if (!page) { drop(id); return null; }
    if (page.unchanged && previous) {
      if (previous === cache.get(id)) { cache.delete(id); cache.set(id, previous); }
      return { ...previous.body, row: page.row, hit: true };
    }
    if (initial) remember(page);
    return page;
  }
  async function list(event, options) {
    check(event);
    let refreshError = '';
    if (options.refresh === true) {
      try { await session.refreshLocalHistory?.(app); }
      catch { refreshError = '本机目录稍后重试'; }
      check(event);
    }
    const { limit, after, archived, workspace, catalogRevision } = options;
    // Sidebar partitions include the current read scope. Strip that display
    // suffix before querying SQLite, then restore it on the public catalog.
    const workspaceKey = typeof workspace === 'string'
      ? workspace.replace(/:(?:[a-f0-9]{64}|signed-out)$/, '') : workspace;
    const result = await store.localHistoryPage({ limit, after, archived, workspace: workspaceKey, catalogRevision, refresh: options.refresh === true });
    check(event);
    const access = require('./history-access');
    const readScope = access.actor(app).readScope || 'signed-out';
    const visible = row => visibleDeviceBranch(app, row.id);
    const catalog = result.localCatalog;
    catalog.workspace = catalog.workspace + ':' + readScope;
    if (catalog.items) catalog.items = catalog.items.filter(visible);
    const rows = result.chats.filter(visible), size = limit || 50;
    // Retired backing rows must not consume page slots. Read ahead in
    // batches so a run of old seeds cannot force a request per hidden row.
    while (rows.length < size && result.next) {
      const more = await store.localHistoryPage({ limit: 200, after: result.next, archived,
        workspace: workspaceKey, catalogRevision: catalog.revision });
      check(event);
      if (more.localCatalog.revision !== catalog.revision) throw Error('Local history changed during pagination');
      rows.push(...more.chats.filter(visible));
      result.next = more.next;
    }
    if (rows.length > size) {
      rows.length = size;
      const last = rows.at(-1);
      result.next = { at: last.replicaUpdatedAt, id: last.id };
    }
    const isApp = await origins.inventory(app);
    // Restored pins and projects can refer to chats outside the first page.
    // Downloaded copies join below and must not inherit the device route.
    for (const item of catalog.items || []) item.deviceHistory = !isApp(item.id);
    result.chats = await Promise.all(rows.map(row => summary(app, row, isApp)));
    check(event);
    if (refreshError) result.refreshError = refreshError;
    return addCopies(app, result, options);
  }
  async function warm() {
    if (warming || foreground || !pending.length) return;
    warming = true;
    try {
      const { id, event } = pending.shift();
      check(event);
      // Prefetch only indexed data. Never scan a native archive or open an editor.
      if (!cache.has(id)) await read(id);
    } catch { /* Optional. The foreground read will retry. */ }
    finally { warming = false; if (pending.length) setImmediate(warm); }
  }
  function prefetch(event, ids) {
    check(event);
    if (!Array.isArray(ids)) return;
    pending = ids.slice(0, 2).filter(id => typeof id === 'string' && id && id.length <= 512).map(id => ({ id, event }));
    setImmediate(warm);
  }
  function readers(sender) {
    if (windows.has(sender)) return windows.get(sender);
    const views = new Map();
    windows.set(sender, views);
    function clear() {
      for (const view of views.values()) void view.close();
      views.clear();
    }
    sender.on?.('did-start-loading', clear);
    sender.once?.('destroyed', clear);
    return views;
  }
  async function open(event, id) {
    check(event);
    if (!id || typeof id !== 'string' || id.length > 512) throw Error('无效的会话标识');
    const start = performance.now();
    const page = await read(id);
    const readMs = performance.now() - start;
    check(event);
    if (!page) return { ok: false, notFound: true };
    const { row } = page;
    if (!visibleDeviceBranch(app, row.id)) return { ok: false, notFound: true };
    if (origins.hasBindings(app) && origins.exists(app, row.id)) return { ok: false, fallback: true };
    const [workCards, labels] = await Promise.all([
      cards(app, { ...row, localHistoryMessageCount: page.total }),
      readLabels(app, row, page).catch(() => ({})),
    ]);
    check(event);
    // Before the transcript index existed a title could be the only SQLite
    // record. Read the selected native archive without opening a running Agent.
    let recovered;
    if (!page.total && !workCards.workOnly) {
      try {
        recovered = await readDesktopArchive(app, row, () => check(event), native);
      } catch { /* A missing or incomplete archive keeps its title and saved cards. */ }
      check(event);
    }
    // A deletion or replacement can win while reading labels, cards or an
    // archive. Never pair those values with text from another generation.
    const revision = page.pageRevision;
    const current = await store.localHistoryWindow(row.id, { ifRevision: revision });
    check(event);
    if (!current?.unchanged) return { ok: false, notFound: true };
    const hasBody = !!(page.total || recovered?.length);
    const selection = labels.modelSelection;
    const model = selection && { name: selection.name, label: selection.model.label, providerId: selection.providerId };
    async function windowAt(limit, before, expand = false) {
      const next = await read(row.id, { limit, before, expand });
      if (!next || next.pageRevision !== revision) throw Error('历史已更新，请重新打开会话');
      if (!recovered?.length) return next;
      const end = Math.min(before ?? recovered.length, recovered.length);
      const { pageOf } = require('./local-history-store.cjs');
      return { ...pageOf(row.id, recovered.length, end, recovered.slice(Math.max(0, end - limit), end).reverse(), expand),
        nextIsUser: recovered[end]?.role === 'user' };
    }
    let first = true;
    const view = await createView({
      row: { id: row.id, title: row.title, adapterId: row.adapterId, displayName: row.displayName,
        deviceHistory: true, historyContentState: hasBody || workCards.workOnly ? 'available' : 'missing' },
      initialLimit: 40, historyPreview: true, allowContinuation: hasBody, choice: model,
      async readWindow(limit, before) {
        if (!first || recovered?.length) return windowAt(limit, before);
        first = false;
        return page;
      },
    });
    check(event);
    const snapshot = workCards.workOnly
      ? { status: 'idle', messages: [], tools: [], workOnly: true, devicePage: true, adapterId: row.adapterId || 'pi' }
      : { ...view.snapshot(), ...labels, devicePage: true };
    const views = readers(event.sender);
    if (!hasBody && !workCards.workOnly) snapshot.historyRecovery = { incomplete: true, mode: 'metadata-only',
      bodyMissing: true, reason: '暂无可预览的本机正文，可尝试加载原始记录' };
    if (page.partial) snapshot.historyRecovery = { incomplete: true, mode: 'device-history',
      reason: '当前显示本机已保存的部分记录' };
    const ref = workCards.workOnly ? '' : 'device-page-' + randomUUID();
    if (ref) {
      view.expand = async position => {
        if (!Number.isSafeInteger(position) || position < 0 || position >= view.snapshot().history.totalMessages)
          throw Error('无效的历史位置');
        const full = await windowAt(1, position + 1, true);
        return full.items[0];
      };
      views.set(ref, view);
    }
    else await view.close();
    return { ok: true, ref, sessionId: row.id, title: titles.decorate(app, row).title, snapshot, workCards,
      live: row.live === true || activeStates.has(row.state) || activeStates.has(row.status),
      timing: { readMs, totalMs: performance.now() - start, source: page.hit ? 'cache' : recovered?.length ? 'archive' : page.source } };
  }
  async function request(event, id, options) {
    foreground++;
    try {
      check(event);
      if (!options) return await open(event, id);
      const views = windows.get(event.sender), view = views?.get(id);
      if (!view) return { ok: false, notFound: true };
      if (options.release) {
        views.delete(id); await view.close(); return { ok: true };
      }
      if (options.expandMessage !== undefined) {
        const message = await view.expand(options.expandMessage);
        check(event);
        return views.get(id) === view && message ? { ok: true, message } : { ok: false };
      }
      const result = await view.loadHistory(options);
      check(event);
      if (views.get(id) !== view) return { ok: false, notFound: true };
      return { ok: true, snapshot: { ...(result || view.snapshot()), devicePage: true } };
    } catch {
      return { ok: false, reason: '暂时无法读取本机会话，请重新打开' };
    } finally { if (!--foreground && pending.length) setImmediate(warm); }
  }
  return { list, request, prefetch };
}
module.exports = { create, readDesktopArchive };
