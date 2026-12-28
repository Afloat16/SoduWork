'use strict';
const accessDefault = require('./history-access');
function excerpt(text, words) {
  text = String(text || '').replace(/\s+/gu, ' ');
  const lower = text.toLocaleLowerCase(), positions = words.map(word => lower.indexOf(word)).filter(index => index >= 0);
  const start = positions.length ? Math.max(0, Math.min(...positions) - 35) : 0;
  return (start ? '…' : '') + text.slice(start, start + 360) + (text.length > start + 360 ? '…' : '');
}

// A word cannot span the space separating a title and a message. Remove
// terms supplied by the title once instead of concatenating it to every body.
function remaining(title, words) {
  if (!words.length) return words;
  const lower = title.toLocaleLowerCase();
  return words.filter(word => !lower.includes(word));
}
function matches(text, terms) {
  const lower = String(text).toLocaleLowerCase();
  return terms.every(term => lower.includes(term));
}

// One budget per sender for native archive pages and SQLite miss metadata.
function searchCache(ttl = 5000, maximum = 8 * 1024 * 1024) {
  const pages = new Map();
  let owner, bytes = 0;
  function clear() { pages.clear(); bytes = 0; }
  function remove(key) {
    const entry = pages.get(key);
    if (entry) { bytes -= entry.bytes; pages.delete(key); }
  }
  function prepare(actor) {
    const next = actor && JSON.stringify([actor.owner, actor.identity?.hub || '', actor.identity?.clientId || '', actor.epoch, actor.readScope]);
    if (owner !== next) { clear(); owner = next; }
    const now = Date.now();
    for (const [key, entry] of pages) if (entry.expires <= now) remove(key);
  }
  function get(key) {
    const entry = pages.get(key);
    if (entry?.expires > Date.now()) return entry.data;
    if (entry) remove(key);
  }
  function set(key, data) {
    remove(key);
    const size = Buffer.byteLength(JSON.stringify(data));
    if (size > maximum) return;
    while (pages.size && bytes + size > maximum) remove(pages.keys().next().value);
    pages.set(key, { data, bytes: size, expires: Date.now() + ttl });
    bytes += size;
  }
  return { clear, prepare, get, set, remove };
}

// Reuse the actor-bound archive reader. Search never receives a renderer path,
// queries cloud message services, or writes an additional conversation store.
function create({ app, session, access = accessDefault, read, readIndexed, maxSessions = 500, maxPages = 8, budgetMs = 15000,
  cacheTtl, maxCacheBytes, cache = searchCache(cacheTtl, maxCacheBytes) }) {
  let epoch = 0;
  const readable = access.assertReadable || access.assertOwner;
  async function search(rawQuery, scopedRows) {
    const query = typeof rawQuery === 'string' ? rawQuery.trim().slice(0, 200) : '';
    const words = query.toLocaleLowerCase().split(/\s+/u).filter(Boolean).slice(0, 12);
    const ticket = ++epoch, captured = access.actor(app), deadline = Date.now() + budgetMs;
    cache.prepare(captured);
    const guard = () => {
      access.assertCurrent(app, captured);
      if (ticket !== epoch) throw Error('SEARCH_CANCELLED');
      if (Date.now() > deadline) throw Error('SEARCH_TIMEOUT');
    };
    guard();
    const result = scopedRows ? { chats: scopedRows } : await session.history(app, Number.MAX_SAFE_INTEGER); guard();
    if (result?.ok === false) throw Error(result.reason || 'SEARCH_HISTORY_UNAVAILABLE');
    const titles = require('./titles');
    const visible = access.visible ? access.visible(app, result.chats || [], captured.identity) : result.chats || [];
    const sharedIds = new Set();
    const rows = visible.filter(row => {
      try {
        if (readable(app, row.id, captured, row)?.sharedOnDevice) sharedIds.add(row.id);
        return true;
      } catch (_) { return false; }
    }).map(row => titles.decorate(app, row));
    const hits = [];
    let partial = rows.length > maxSessions, cursor = 0;
    const work = async () => {
      while (cursor < rows.length) {
        const index = cursor++, row = rows[index]; guard();
        const title = String(row.title || row.name || '');
        const hit = { id: row.id, title, at: row.at || row.updatedAt || 0, text: String(row.summary || '').slice(0, 360) };
        const terms = remaining(title, words);
        if (!terms.length || matches(hit.text, terms)) { hits.push(hit); continue; }
        const indexed = readIndexed && (row.deviceHistory || row.cached);
        if (row.cloud || (row.adapterId && row.adapterId !== 'pi' && !indexed)) { partial = true; continue; }
        if (index >= maxSessions) continue;
        try {
          let offset = 0, found = false;
          for (let page = 0; page < maxPages; page++) {
            // A native task or memory binding can change without a new message.
            // Cross-account searches must recheck the archive before showing an excerpt.
            const cacheable = !sharedIds.has(row.id) && typeof row.path === 'string' &&
              require('node:path').isAbsolute(row.path) && Number(row.at) > 0 && Number.isSafeInteger(row.count);
            const key = JSON.stringify([row.id, row.path || '', row.at || 0, row.count || 0, offset]);
            let data = cacheable && cache.get(key);
            if (!data) {
              if (!cacheable) cache.remove(key);
              if (indexed) {
                const result = await readIndexed(row.id, { after: offset, limit: 200 });
                if (result) data = { ...result, nextOffset: result.nextCursor };
              }
              if (!data) data = await read('conversations.messages', { id: row.id, offset, limit: 400 }, guard);
              guard();
              if (cacheable) cache.set(key, data);
            }
            if (data.requiresSegment || data.format !== 'messages') { partial = true; break; }
            const position = (data.items || []).findIndex(message => matches(message.text, terms));
            if (position >= 0) {
              hits.push({ ...hit, text: excerpt(data.items[position].text, words), serverMatched: true, messageIndex: offset + position }); found = true; break;
            }
            if (data.nextOffset == null) { found = true; break; }
            if (!(data.nextOffset > offset)) throw Error('SEARCH_PAGING_STALLED');
            offset = data.nextOffset;
          }
          if (!found) partial = true;
        } catch (error) { guard(); partial = true; }
      }
    };
    await Promise.all([work(), work()]); guard();
    // Ownership may have changed during an asynchronous archive read.
    const checked = new Map(rows.map(row => [row.id, row]));
    return { ok: true, chats: hits.filter(row => {
      try { readable(app, row.id, captured, checked.get(row.id)); return true; } catch (_) { return false; }
    }), partial: query ? partial : false };
  }
  return { search, cancel() { epoch++; }, dispose() { epoch++; cache.clear(); } };
}
// Trusted desktop only. Keep SQLite rows private and use the scoped reader
// separately for downloaded copies. A local hit never needs a runtime handle.
function desktopSearch({ app, session, store, access, scoped, cache }) {
  const { isLocalHistoryRow } = require('./local-history-store.cjs');
  const { visibleDeviceBranch } = require('./requirement-partitions.cjs');
  const titles = require('./titles'), origins = require('./app-origin.cjs');
  const { automaticAccountCache } = require('./history-cache-policy.cjs');
  const profile = app.getPath('userData');
  let epoch = 0, loading;
  function check() {
    if (app.getPath('userData') !== profile || session.desktopHistoryStore() !== store) throw Error('SEARCH_CANCELLED');
  }
  function summary(row, hasApps) {
    const title = titles.decorate(app, row).title || row.name || '';
    return { id: row.id, title: typeof title === 'string' ? title : '', at: row.replicaUpdatedAt || 0,
      adapterId: typeof row.adapterId === 'string' ? row.adapterId : 'pi', cloud: false,
      deviceHistory: !hasApps || !origins.exists(app, row.id) };
  }
  async function readDirectory() {
    const rows = [], hasApps = origins.hasBindings(app);
    let after, workspace, catalogRevision, copies;
    do {
      check();
      const page = await store.localHistoryPage({ after, limit: 200, workspace, catalogRevision });
      check();
      if (!page.ok) throw Error('SEARCH_HISTORY_UNAVAILABLE');
      if (catalogRevision !== undefined && page.localCatalog.revision !== catalogRevision) throw Error('SEARCH_CANCELLED');
      workspace = page.localCatalog.workspace;
      catalogRevision = page.localCatalog.revision;
      copies ??= (page.accountRows || []).filter(row => !row.archived && !row.deleted && !automaticAccountCache(row));
      for (const row of page.chats) {
        if (isLocalHistoryRow(row) && !row.archived && visibleDeviceBranch(app, row.id)) rows.push(summary(row, hasApps));
      }
      after = page.next;
    } while (after && rows.length < 5000);
    return { rows, copies, partial: !!after, workspace, catalogRevision };
  }
  // The renderer asks for matching bodies and title suggestions together.
  // Share in-flight reads only. No cached result can outlive a deletion.
  async function inventory(guard) {
    loading ??= readDirectory().finally(() => { loading = null; });
    const view = await loading;
    guard();
    return view;
  }
  async function confirm(view, guard) {
    guard();
    if (!store.catalogVersion) return;
    const version = await store.catalogVersion();
    guard();
    if (version.workspace !== view.workspace || version.revision !== view.catalogRevision) throw Error('SEARCH_CANCELLED');
  }
  async function history() {
    const view = await inventory(check);
    // An empty pre-index installation may still have legacy archive entries.
    if (!view.catalogRevision && !view.rows.length && !view.copies.length) return null;
    const actor = access.actor(app);
    const items = new Map(view.rows.map(row => [row.id, row]));
    let partial = view.partial;
    if (actor.readScope) {
      const extra = [...view.copies];
      let after;
      do {
        let page;
        try { page = await session.history(app, { source: 'account', limit: 200, after }); }
        catch { partial = true; break; }
        check(); access.assertCurrent(app, actor);
        if (!page?.ok) { partial = true; break; }
        extra.push(...page.chats);
        after = page.next;
      } while (after && extra.length < 5000);
      partial ||= !!after;
      for (const row of require('./requirement-partitions.cjs').visibleRows(app, extra)) {
        if (items.has(row.id) || row.deleted || row.archived) continue;
        try { access.assertReadable(app, row.id, actor, row); } catch { continue; }
        items.set(row.id, { id: String(row.id), title: String(row.title || row.name || ''),
          at: typeof row.at === 'string' || Number.isFinite(row.at) ? row.at : 0,
          adapterId: String(row.adapterId || 'pi'), cloud: row.cloud === true });
      }
    }
    await confirm(view, check);
    if (actor.readScope) access.assertCurrent(app, actor);
    return { ok: true, items: [...items.values()].slice(0, 5000), partial: partial || items.size > 5000 };
  }
  async function search(rawQuery) {
    const ticket = ++epoch, deadline = Date.now() + 15000;
    const guard = () => {
      check();
      if (ticket !== epoch) throw Error('SEARCH_CANCELLED');
      if (Date.now() > deadline) throw Error('SEARCH_TIMEOUT');
    };
    const query = typeof rawQuery === 'string' ? rawQuery.trim().slice(0, 200) : '';
    const words = query.toLocaleLowerCase().split(/\s+/u).filter(Boolean).slice(0, 12);
    const view = await inventory(guard);
    if (!view.catalogRevision && !view.rows.length && !view.copies.length) return null;
    // Device rows stay readable offline. Copies still go through the actor-bound
    // reader, and can never use a local miss to bypass its ownership checks.
    const actor = view.copies.length ? access.actor(app) : null;
    cache.prepare(actor);
    const chats = [], misses = [];
    let partial = view.partial;
    for (const [index, row] of view.rows.entries()) {
      guard();
      const terms = remaining(row.title, words);
      if (!terms.length) { chats.push(row); continue; }
      if (index >= 500) { partial = true; continue; }
      try {
        const key = 'miss:' + row.id;
        const old = row.deviceHistory && cache.get(key);
        // A refined query must imply every previous body term. A title edit
        // can change which terms the body must supply, even at the same revision.
        const expected = old && old.terms.every(term => terms.some(word => word.includes(term))) ? old.revision : undefined;
        let before, revision, complete = row.deviceHistory;
        for (let page = 0; page < 8; page++) {
          const result = await store.localHistoryWindow(row.id, { limit: 200, before,
            ...(page === 0 && expected ? { ifRevision: expected } : {}) });
          guard();
          if (!result || result.row.id !== row.id || revision && revision !== result.pageRevision) throw Error('SEARCH_CHANGED');
          revision = result.pageRevision;
          if (result.unchanged) {
            if (page || !expected || revision !== expected) throw Error('SEARCH_CHANGED');
            break;
          }
          if (result.partial || !['transcript', 'snapshot'].includes(result.source)) complete = false;
          let { items, start } = result;
          if (result.source === 'missing' && !result.row.workOnly) {
            const messages = await require('./desktop-history-reader.cjs').readDesktopArchive(app, result.row, guard);
            guard();
            if (!messages.length) { partial = true; break; }
            start = Math.max(0, messages.length - 1600);
            items = messages.slice(start);
            partial ||= start > 0;
          }
          partial ||= !!result.partial;
          let found = false;
          for (const [offset, entry] of items.entries()) {
            let item = entry;
            if (item.historyDisplayTruncated) {
              complete = false;
              const expanded = await store.localHistoryWindow(row.id, { expand: true, before: start + offset + 1, limit: 1 });
              guard();
              if (expanded?.pageRevision !== revision) throw Error('SEARCH_CHANGED');
              item = expanded.items[0];
              partial ||= !!item.historyDisplayTruncated;
            }
            if (!matches(item.text, terms)) continue;
            chats.push({ ...row, messageIndex: start + offset, serverMatched: true, text: excerpt(item.text, words),
              ...(row.deviceHistory && result.source !== 'missing' ? { pageRevision: revision } : {}) });
            found = true;
            break;
          }
          if (found) break;
          if (!result.start) {
            if (complete && revision && result.start === 0) misses.push([key, { revision, terms }]);
            break;
          }
          if (before !== undefined && result.start >= before) throw Error('SEARCH_PAGING_STALLED');
          before = result.start;
          if (page === 7) partial = true;
        }
      } catch { guard(); partial = true; }
    }
    if (actor?.readScope) {
      access.assertCurrent(app, actor);
      const other = await scoped.search(query, view.copies);
      access.assertCurrent(app, actor);
      chats.push(...require('./requirement-partitions.cjs').visibleRows(app, other.chats));
      partial ||= other.partial;
    }
    await confirm(view, guard);
    if (actor?.readScope) access.assertCurrent(app, actor);
    guard();
    for (const [key, data] of misses) cache.set(key, data);
    return { ok: true, chats, partial: !!query && partial };
  }
  return { store, search, history, cancel() { epoch++; } };
}
function localSession(local) {
  return {
    history: (...args) => local.history(...args),
    historyEntry: (...args) => local.historyEntry(...args),
    async archivedConversation(app, id) {
      const result = await local.historyEntry(app, id);
      return result?.ok ? { ...result.entry, adapterId: 'pi' } : null;
    },
  };
}
function install({ app, ipcMain, BrowserWindow, getRendererRoot }) {
  const trusted = require('../app-menu-info.cjs').createTrustedWindow({ app, BrowserWindow, getRendererRoot });
  const session = require('../agent-runtime/pi-session-bridge');
  const local = {
    async history(app) {
      const chats = []; let after;
      do {
        const page = await session.history(app, { source: 'local', limit: 200, after });
        if (page.ok === false) return page;
        chats.push(...page.chats); after = page.next;
      } while (after);
      return { ok: true, chats };
    },
    indexedHistoryRow: id => session.indexedHistoryRow(id),
    archivedConversation: (_app, id) => session.indexedHistoryRow(id),
    historyEntry: (...args) => require('../pi-session/session').historyEntry(...args),
  };
  const access = { ...accessDefault, assertReadable: accessDefault.assertDeviceReadable, visible: accessDefault.visibleOnDevice,
    assertCurrent: (profile, captured) => accessDefault.assertLocalCurrent(profile, captured) };
  const metadata = require('../app-readonly-history.cjs').create({ app, session, access });
  const searches = new Map();
  function serviceFor(event) {
    let service = searches.get(event.sender.id);
    if (!service) {
      const cache = searchCache();
      const scoped = create({ app, session: local, access, cache, readIndexed: session.readIndexedHistory, read: require('../app-readonly-history.cjs').create({ app, session: local, access,
        readCloud: async () => { throw Error('SEARCH_CLOUD_BODY_UNAVAILABLE'); } }) });
      service = { scoped, cache, cancel() { this.desktop?.cancel(); scoped.cancel(); },
        dispose() { this.desktop?.cancel(); scoped.dispose(); } };
      searches.set(event.sender.id, service);
      event.sender.once('destroyed', () => { service.dispose(); searches.delete(event.sender.id); });
    }
    const store = session.desktopHistoryStore?.();
    if (service.desktop?.store !== store) {
      service.dispose();
      service.desktop = store && desktopSearch({ app, session, store, access, scoped: service.scoped, cache: service.cache });
    }
    return service;
  }
  ipcMain.handle('conversation-search', async (event, query) => {
    if (!trusted(event)) throw Error('Search requires a trusted application window');
    const service = serviceFor(event);
    const page = await service.desktop?.search(query);
    if (!trusted(event)) throw Error('SEARCH_CANCELLED');
    if (page) return page;
    const actor = access.actor(app), result = await service.scoped.search(query);
    access.assertCurrent(app, actor);
    if (!trusted(event)) throw Error('SEARCH_CANCELLED');
    return { ...result, chats: require('./requirement-partitions.cjs').visibleRows(app, result.chats, actor) };
  });
  ipcMain.handle('conversation-search-history', async event => {
    if (!trusted(event)) throw Error('Search requires a trusted application window');
    const page = await serviceFor(event).desktop?.history();
    if (!trusted(event)) throw Error('SEARCH_CANCELLED');
    if (page) return page;
    const actor = access.actor(app);
    const reader = actor.readScope ? metadata : require('../app-readonly-history.cjs').create({ app, session: local, access, localOnly: true });
    const result = await reader('conversations.list', { limit: 5000 }, () => {
      if (!trusted(event)) throw Error('SEARCH_CANCELLED');
    });
    access.assertCurrent(app, actor);
    return { ...result, items: require('./requirement-partitions.cjs').visibleRows(app, result.items, actor) };
  });
  ipcMain.on('conversation-search-cancel', (event, clearCache) => {
    if (!trusted(event)) return;
    const service = searches.get(event.sender.id);
    if (clearCache === true) service?.dispose(); else service?.cancel();
  });
}
module.exports = { create, install, localSession };
