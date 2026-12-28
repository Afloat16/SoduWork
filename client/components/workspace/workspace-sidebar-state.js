/* Local sidebar organization only. Never changes conversation/workspace contents. */
(function (global) {
  'use strict';
  const unique = values => [...new Set((Array.isArray(values) ? values : []).filter(v => typeof v === 'string' && v && v.length < 512))];
  const copy = value => JSON.parse(JSON.stringify(value));
  // These exact prefixes/stems were shipped by this application. Recovery only
  // inspects the current profile; it never opens another product's data directory.
  const previousPrefixes = ['soduwork_work_sidebar_projects_v1:', 'soduwork_sidebar_projects_v1:'];
  const previousTaskStems = new Set(['soduwork_work_tasks_v5', 'soduwork_tasks_v5']);
  const accountPrefix = 'soduwork_sidebar_v1:';
  const localPrefix = 'soduwork_sidebar_device_v1:';
  let localHistory = null;
  function setLocalHistory(catalog, rows = []) {
    if (!catalog || typeof catalog.workspace !== 'string' || !catalog.workspace ||
        !Number.isSafeInteger(catalog.revision) || catalog.revision < 0) return false;
    if (localHistory?.workspace === catalog.workspace && catalog.revision < localHistory.revision) return false;
    if (Array.isArray(catalog.items)) {
      const records = new Map(), aliases = new Map(), origins = new Map();
      for (const item of catalog.items) {
        if (!item || typeof item.id !== 'string' || !item.id || item.id.length >= 512) continue;
        records.set(item.id, { id: item.id, deviceHistory: item.deviceHistory === true, archived: item.archived === true, deleted: item.deleted === true,
          historyAliasIds: unique(item.historyAliasIds), originIds: unique(item.originIds) });
      }
      const claims = new Map();
      for (const id of records.keys()) aliases.set(id, id);
      for (const item of records.values()) for (const alias of item.historyAliasIds) {
        if (!claims.has(alias)) claims.set(alias, []);
        claims.get(alias).push(item);
      }
      for (const [alias, owners] of claims) {
        if (records.has(alias) && !records.get(alias).deleted) continue;
        // Native joins retain retired child tombstones. Their IDs belong to
        // the active parent's explicit alias set, not to the retired row.
        const active = owners.filter(owner => !owner.deleted), candidates = active.length ? active : owners;
        aliases.set(alias, candidates.length === 1 ? candidates[0].id : null);
      }
      for (const item of records.values()) for (const origin of item.originIds) {
        if (aliases.has(origin) || item.deleted) continue;
        origins.set(origin, origins.has(origin) && origins.get(origin) !== item.id ? null : item.id);
      }
      localHistory = { workspace: catalog.workspace, revision: catalog.revision, records, aliases, origins,
        rows: localHistory?.workspace === catalog.workspace ? localHistory.rows : new Map() };
    } else if (!localHistory || localHistory.workspace !== catalog.workspace || localHistory.revision !== catalog.revision) return false;
    for (const row of rows) {
      const id = localHistory.aliases.get(row?.id);
      if (id) localHistory.rows.set(id, localSnapshot({ ...row, id }));
    }
    return true;
  }
  function localSnapshot(row) {
    const result = snapshot(row);
    // Account task bindings are resolved by main when opening the saved record.
    delete result.taskId; delete result.taskIds; delete result.mode;
    return result;
  }
  function sourceDisplayAliases(items) {
    const auth = global.SoduWorkAPI?.clientAuthSnapshot?.();
    const aliases = new Map();
    if (!localHistory || !auth?.user?.id || !auth.clientId) return aliases;
    const native = new Map();
    for (const row of items) {
      const id = localHistory.aliases.get(row?.id), record = localHistory.records.get(id);
      if (id && row.id === id && record && !record.archived && !record.deleted &&
          !row.archived && !row.deleted && !row.pending && !row.cached && !row.source &&
          !row.cloud && !row.accountConversation && !row.accountProjection && !row.remoteProjection)
        native.set(id, row);
    }
    for (const row of items) {
      if (!row?.accountConversation || row.accountCanSend !== true || row.archived || row.deleted ||
          row.sourceClientId !== auth.clientId || row.contentLocation && row.contentLocation !== 'source') continue;
      const id = localHistory.aliases.get(row.sourceSessionId);
      if (!native.has(id) || row.id === id) continue;
      aliases.set(row.id, native.get(id));
    }
    // These aliases are presentation-only, recomputed from the current actor
    // and confirmed native catalog. Never persist them or grant lifecycle rights.
    return aliases;
  }
  function hubIdentity(value) {
    try {
      const url = new URL(String(value || ''));
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') return '';
      // Accounts are scoped to the exact service origin; do not alias deployments.
      return url.origin;
    } catch (_) { return ''; }
  }
  function previousIdentity(value) {
    try {
      const parts = String(value).split('@');
      if (parts.length !== 4 || !previousTaskStems.has(parts[0])) return null;
      const [hub, device, user] = parts.slice(1).map(decodeURIComponent);
      if (!hubIdentity(hub) || !device || !user || user === 'unbound') return null;
      return { hub, device, user };
    } catch (_) { return null; }
  }
  function accountOptions({ storage, api }) {
    const previous = String(api?.taskStorageKey?.('tasks') || '');
    const fallback = previousIdentity(previous);
    const auth = api?.clientAuthSnapshot?.();
    const user = String(auth ? auth.user?.id || '' : fallback?.user || '');
    const hub = hubIdentity(api?.hubBase?.() || fallback?.hub);
    const device = String(auth?.clientId || fallback?.device || '');
    const key = accountPrefix + encodeURIComponent(JSON.stringify([hub, user]));
    const viewer = { hub, user };
    if (!hub || !user || user === 'unbound') return {
      key, viewer, writable: false, storage: { getItem: () => null }, deviceStorage: storage,
    };
    return { storage, key, viewer, deviceStorage: storage, migrate() {
      const candidates = [];
      for (let index = 0; index < storage.length; index++) {
        const oldKey = storage.key(index);
        const prefix = previousPrefixes.find(value => oldKey?.startsWith(value));
        if (!prefix) continue;
        let decoded;
        try { decoded = decodeURIComponent(oldKey.slice(prefix.length)); } catch (_) { continue; }
        const owner = previousIdentity(decoded);
        if (!owner || owner.user !== user || hubIdentity(owner.hub) !== hub) continue;
        const exact = oldKey === previousPrefixes[0] + encodeURIComponent(previous);
        candidates.push({ key: oldKey, rank: exact ? -1 :
          (owner.device === device ? 0 : 100) + (owner.hub === api?.hubBase?.() ? 0 : 10) + previousPrefixes.indexOf(prefix) });
      }
      candidates.sort((a, b) => a.rank - b.rank);
      if (!candidates.length) return null;
      const best = candidates.filter(item => item.rank === candidates[0].rank);
      const values = best.map(item => storage.getItem(item.key));
      if (new Set(values).size !== 1) throw Error('Conflicting previous sidebar snapshots');
      return values[0];
    } };
  }
  function timestamp(value) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(String(value || ''));
    return Number.isFinite(parsed) ? parsed : 0;
  }
  function applyProjectUpdate(projects, project) {
    const index = projects.findIndex(row => row.id === project.id);
    if (project.deleted) {
      if (index >= 0) projects.splice(index, 1);
    } else if (index >= 0) {
      projects[index] = { ...projects[index], ...project };
    } else {
      projects.push({ ...project });
    }
  }
  function createdAt(row) {
    return timestamp(row && (row.createdAt ?? row.created ?? row.at ?? row.updatedAt));
  }
  // A transcript update may be an assistant token, a title change or a timer.
  // Only explicit desktop submissions can advance the sidebar's activity clock.
  const sendTimesKey = key => 'soduwork_chat_sends_v1:' + key;
  function sendTimes(storage, key, deferWrites) {
    const storageId = sendTimesKey(key);
    const pending = new Map();
    let raw, times = new Map(), timer = null;
    function put(id, at) {
      if (at <= (times.get(id) || 0)) return false;
      times.delete(id);
      times.set(id, at);
      if (times.size > 4096) {
        const oldest = times.keys().next().value;
        times.delete(oldest);
        pending.delete(oldest);
      }
      return true;
    }
    function refresh() {
      try {
        const value = storage.getItem(storageId);
        if (value === raw) return;
        raw = value;
        const entries = JSON.parse(value || '[]');
        times = new Map(entries.filter(pair => Array.isArray(pair) && typeof pair[0] === 'string' &&
          Number.isSafeInteger(pair[1]) && pair[1] > 0));
        // Another window may have saved between our receipt and the flush.
        for (const [id, at] of pending) put(id, at);
        return true;
      } catch (_) { /* Storage errors must not interrupt sending or rendering. */ }
    }
    function flush() {
      if (timer !== null) global.clearTimeout(timer);
      timer = null;
      if (!pending.size) return;
      refresh();
      save();
    }
    function save() {
      try {
        const value = JSON.stringify([...times]);
        storage.setItem(storageId, value);
        raw = value;
        pending.clear();
      } catch (_) { /* Keep the in-memory order if the profile is full. */ }
    }
    function record(id, at) {
      const changed = refresh();
      if (typeof id !== 'string' || !id || id.length >= 512 || !Number.isSafeInteger(at)) return false;
      const evicts = times.size >= 4096 && !times.has(id);
      if (!put(id, at)) return false;
      pending.set(id, at);
      // Only a mounted sidebar owns a timer. Short-lived composers save immediately.
      if (!deferWrites) save();
      else if (timer === null) timer = global.setTimeout(flush, 100);
      return { single: !changed && !evicts };
    }
    function forget(ids) {
      refresh();
      const size = times.size;
      for (const id of ids) { times.delete(id); pending.delete(id); }
      if (times.size !== size) save();
    }
    return { refresh, record, forget, flush, get: id => times.get(id) || 0 };
  }
  function applicationFields(value) {
    if (typeof value?.appId !== 'string' || !value.appId.trim()) return {};
    const appIcon = applicationIcon(value.appIcon);
    return { appId: value.appId.trim().slice(0, 512), lastChatId: String(value.lastChatId || '').slice(0, 512),
      ...(appIcon ? {appIcon} : {}) };
  }
  function applicationIcon(value) {
    try { return global.SoduWorkPluginIcon?.normalize(value) || ''; } catch (_) { return ''; }
  }
  function storageKey(api) {
    return accountOptions({ api }).key;
  }
  function normalizedManualOrder(value) {
    const source = value && typeof value === 'object' ? value : {};
    const projects = source.projects && typeof source.projects === 'object' ? source.projects : {};
    return {
      recent: source.recent === true,
      projects: Object.fromEntries(Object.entries(projects).filter(([id, enabled]) =>
        /^project-[\w-]+$/.test(id) && enabled === true)),
      projectOrder: unique((Array.isArray(source.projectOrder) ? source.projectOrder : [])
        .filter(id => /^project-[\w-]+$/.test(id))),
    };
  }
  function normalized(value) {
    const source = value && typeof value === 'object' ? value : {};
    const pins = unique(source.pins);
    const archivedIds = new Set();
    const archivedChatIdsSeen = new Set();
    const archivedProjects = (Array.isArray(source.archivedProjects) ? source.archivedProjects : []).filter(p =>
      p && typeof p.id === 'string' && /^project-[\w-]+$/.test(p.id) && !archivedIds.has(p.id) && archivedIds.add(p.id)).map(p => ({
        id: p.id, name: String(p.name || '未命名项目').slice(0, 120), ...applicationFields(p),
        folders: unique(p.folders), collapsed: !!p.collapsed,
        businessProjectId: String(p.businessProjectId || '').slice(0, 120),
        chatIds: unique(p.chatIds).filter(id => !archivedChatIdsSeen.has(id) && archivedChatIdsSeen.add(id)),
        createdAt: Number(p.createdAt) || 0,
        archivedAt: Number(p.archivedAt) || Date.now(),
      }));
    const archivedChatIds = new Set(archivedProjects.flatMap(p => p.chatIds));
    /* Project membership is exclusive across projects; independent pins may coexist with membership and duplicate display. */
    const allocated = new Set();
    const projects = (Array.isArray(source.projects) ? source.projects : []).filter(p =>
      p && typeof p.id === 'string' && /^project-[\w-]+$/.test(p.id) && !archivedIds.has(p.id) && archivedIds.add(p.id)).map(p => ({
        id: p.id, name: String(p.name || '未命名项目').slice(0, 120), ...applicationFields(p),
        folders: unique(p.folders), collapsed: !!p.collapsed,
        businessProjectId: String(p.businessProjectId || '').slice(0, 120),
        chatIds: unique(p.chatIds).filter(id => !archivedChatIds.has(id) && !allocated.has(id) && allocated.add(id)),
        createdAt: Number(p.createdAt) || 0,
      }));
    for (const p of [...projects, ...archivedProjects]) {
      if (p.appId && !p.chatIds.includes(p.lastChatId)) p.lastChatId = '';
    }
    const activePins = pins.filter(id => !archivedChatIds.has(id));
    const activeRecent = unique(source.recent).filter(id => !allocated.has(id) && !archivedChatIds.has(id));
    return { version: 1, projects, archivedProjects, pins: activePins, recent: activeRecent,
      rows: (Array.isArray(source.rows) ? source.rows : []).filter(row => row && typeof row.id === 'string').map(snapshot),
      manualOrder: normalizedManualOrder(source.manualOrder), collapsed: !!source.collapsed };
  }
  function snapshot(row) {
    // Keep enough metadata to open an older grouped chat outside the latest-50 window,
    // but never persist messages, attachments, credentials, or stale running status.
    const out = { id: String(row.id), title: String(row.title || '未命名对话'),
      state: 'completed', live: false, pending: false };
    for (const key of ['customTitle', 'titleUpdatedAt', 'adapterId', 'runtime', 'createdAt', 'created', 'updatedAt', 'at', 'taskId', 'taskIds', 'mode']) {
      if (row[key] !== undefined) out[key] = row[key];
    }
    if (Array.isArray(row.usedHarnesses)) out.usedHarnesses = unique(row.usedHarnesses);
    if (typeof row.workOnly === 'boolean') out.workOnly = row.workOnly;
    if (typeof row.draftAdapterId === 'string') out.draftAdapterId = row.draftAdapterId.slice(0, 160);
    if (typeof row.cloud === 'boolean') out.cloud = row.cloud;
    if (typeof row.cached === 'boolean') out.cached = row.cached;
    if (row.sidebarOrderOnly === true) out.sidebarOrderOnly = true;
    if (row.sidebarPlacementExplicit === true) out.sidebarPlacementExplicit = true;
    if (Number.isFinite(row.sidebarOrderAt) && row.sidebarOrderAt > 0) out.sidebarOrderAt = row.sidebarOrderAt;
    return out;
  }
  const retiredRequirementView = id => typeof id === 'string' && id.startsWith('rq-view-');
  function visibleSavedRow(row) {
    if (retiredRequirementView(row.id)) return false;
    const localDirectory = localHistory || global.soduWorkAPI?.conversationSession?.localHistorySupported === true;
    const accountSnapshot = row.adapterId === 'account-sync' || /^(?:acct-|account:)/.test(row.id);
    if (!accountSnapshot && (row.cloud && !row.cached || !localDirectory)) return true;
    // Retired account snapshots are not history authority, including before
    // async local discovery completes. Keep their bytes for recovery; only a
    // currently authorized native/import record may make them visible again.
    const id = localHistory?.aliases.get(row.id), record = localHistory?.records.get(id);
    return Boolean(record && !record.archived && !record.deleted);
  }
  function sourceOwner(key) {
    if (key.startsWith(accountPrefix)) {
      try {
        const owner = JSON.parse(decodeURIComponent(key.slice(accountPrefix.length)));
        return Array.isArray(owner) && owner.length === 2 && hubIdentity(owner[0]) &&
          typeof owner[1] === 'string' && owner[1] && owner[1] !== 'unbound' ? key : '';
      } catch (_) { return ''; }
    }
    const prefix = previousPrefixes.find(value => key.startsWith(value));
    if (!prefix) return '';
    try {
      const owner = previousIdentity(decodeURIComponent(key.slice(prefix.length)));
      return owner ? accountPrefix + encodeURIComponent(JSON.stringify([hubIdentity(owner.hub), owner.user])) : '';
    } catch (_) { return ''; }
  }
  function localProject(project, chatIds) {
    // A shared folder group conveys local organization, never account authorization.
    return { id: project.id, name: project.name, folders: project.folders, chatIds,
      collapsed: project.collapsed, createdAt: project.createdAt,
      ...(project.archivedAt ? { archivedAt: project.archivedAt } : {}) };
  }
  function orderedProjects(projects, order) {
    // Manual ordering (drag) wins over rebuild heuristics: known IDs keep the
    // saved sequence, IDs absent from it keep their current relative order.
    const wanted = unique(order);
    if (!wanted.length || !Array.isArray(projects)) return projects;
    const positions = new Map(wanted.map((id, index) => [id, index]));
    const ordered = projects.filter(project => positions.has(project.id))
      .sort((a, b) => positions.get(a.id) - positions.get(b.id));
    const rest = projects.filter(project => !positions.has(project.id));
    return [...ordered, ...rest];
  }
  function createDevicePartition(storage, key) {
    let shared = null, sharedKey = '', sharedRaw = null;
    const enabled = () => !!storage && key.startsWith(accountPrefix) && !!localHistory;
    const canonical = id => localHistory?.aliases.get(String(id || '')) || '';
    // A downloaded copy can inherit legacy organization from its origin, but
    // the origin remains an independent account conversation and lifecycle.
    const migrationId = id => canonical(id) || localHistory?.origins.get(String(id || '')) || '';
    const localIds = ids => unique((ids || []).map(canonical).filter(Boolean));
    const remoteIds = ids => unique(ids).filter(id => !canonical(id));
    function orderedIds(deviceIds, accountIds) {
      const local = localIds(deviceIds), positions = new Map(local.map((id, index) => [id, index]));
      const account = unique((accountIds || []).map(id => canonical(id) || id));
      const boundaries = new Array(account.length);
      let boundary = local.length;
      for (let index = account.length - 1; index >= 0; index--) {
        if (positions.has(account[index])) boundary = positions.get(account[index]);
        boundaries[index] = boundary;
      }
      // Account lists retain local IDs only as placement anchors. Membership
      // and local relative order always come from the current device state.
      const buckets = new Map();
      let minimum = 0;
      account.forEach((id, index) => {
        if (canonical(id)) return;
        const at = Math.max(minimum, boundaries[index]); minimum = at;
        if (!buckets.has(at)) buckets.set(at, []);
        buckets.get(at).push(id);
      });
      const result = [];
      local.forEach((id, index) => { result.push(...(buckets.get(index) || []), id); });
      return result.concat(buckets.get(local.length) || []);
    }
    const owns = id => (shared.projectOwners[id] || []).includes(key);
    // Older builds stored local titles separately from the account's layout.
    // Recover missing rows only for verified device IDs still in that layout.
    // A stale account partition must never bring back a removed pin or group.
    function recoverScopedRows(next, fresh, keys) {
      if (!keys.length) return;
      const missing = new Set([...next.pins, ...next.recent,
        ...next.projects.flatMap(project => project.chatIds), ...next.archivedProjects.flatMap(project => project.chatIds)]
        .filter(id => fresh.has(id) && localHistory.records.get(id)?.deviceHistory && !localHistory.records.get(id).deleted));
      for (const row of next.rows) missing.delete(row.id);
      for (const sourceKey of keys.sort()) {
        if (!missing.size) break;
        let previous;
        try { previous = JSON.parse(storage.getItem(sourceKey)); } catch (_) { continue; }
        if (previous?.version !== 1 || !Array.isArray(previous.rows)) continue;
        for (const row of previous.rows) {
          const id = canonical(row?.id);
          if (missing.delete(id)) next.rows.push(localSnapshot({ ...row, id }));
        }
      }
    }
    function read(account) {
      if (!enabled()) return account;
      sharedKey = localPrefix + encodeURIComponent(localHistory.workspace);
      const raw = storage.getItem(sharedKey);
      if (!shared || raw !== sharedRaw) {
        const parsed = raw === null ? {} : JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
            (parsed.version !== undefined && parsed.version !== 1)) throw Error('Invalid local sidebar state');
        shared = { ...normalized(parsed), migratedIds: unique(parsed.migratedIds),
          projectOwners: Object.fromEntries(Object.entries(parsed.projectOwners || {}).filter(([id]) => /^project-[\w-]+$/.test(id))
            .map(([id, owners]) => [id, unique(owners).filter(owner => sourceOwner(owner) === owner)])) };
        sharedRaw = raw;
      }
      const remap = ids => unique((ids || []).map(id => canonical(id) || id));
      const canonicalRows = new Map();
      for (const row of shared.rows) {
        const id = canonical(row.id) || row.id;
        if (!canonicalRows.has(id) || row.id === id) canonicalRows.set(id, localSnapshot({ ...row, id }));
      }
      const canonicalState = { ...normalized({ ...shared, pins: remap(shared.pins), recent: remap(shared.recent),
        projects: shared.projects.map(project => ({ ...project, chatIds: remap(project.chatIds) })),
        archivedProjects: shared.archivedProjects.map(project => ({ ...project, chatIds: remap(project.chatIds) })),
        rows: [...canonicalRows.values()] }),
        migratedIds: unique([...shared.migratedIds, ...remap(shared.migratedIds)]), projectOwners: shared.projectOwners };
      const canonicalValue = JSON.stringify(canonicalState);
      const referencesChanged = canonicalValue !== JSON.stringify(shared);
      shared = canonicalState;
      const migrated = new Set(shared.migratedIds);
      const fresh = new Set([...localHistory.records.keys()].filter(id => !migrated.has(id)));
      if (fresh.size) {
        const next = copy(shared), sources = [], scopedKeys = [];
        const scopedPrefix = sharedKey + encodeURIComponent(':');
        for (let index = 0; index < storage.length; index++) {
          const sourceKey = storage.key(index), owner = sourceOwner(sourceKey || '');
          if (owner) sources.push({ sourceKey, owner });
          else if (sourceKey?.startsWith(scopedPrefix) && /^(?:[a-f0-9]{64}|signed-out)$/.test(sourceKey.slice(scopedPrefix.length)))
            scopedKeys.push(sourceKey);
        }
        sources.sort((a, b) => Number(b.sourceKey === key) - Number(a.sourceKey === key) || a.sourceKey.localeCompare(b.sourceKey));
        const freshIds = ids => unique((ids || []).map(migrationId))
          .filter(id => fresh.has(id) && !localHistory.records.get(id).deleted);
        for (const source of sources) {
          let value;
          try {
            value = JSON.parse(storage.getItem(source.sourceKey));
            if (!value || typeof value !== 'object' || Array.isArray(value) ||
                (value.version !== undefined && value.version !== 1)) continue;
          } catch (_) { continue; }
          const previous = normalized(value);
          next.pins = unique([...next.pins, ...freshIds(previous.pins)]);
          next.recent = unique([...next.recent, ...freshIds(previous.recent)]);
          if (freshIds(previous.recent).length && previous.manualOrder.recent) next.manualOrder.recent = true;
          for (const section of ['projects', 'archivedProjects']) for (const project of previous[section]) {
            const chatIds = freshIds(project.chatIds);
            if (!chatIds.length) continue;
            const old = [...next.projects, ...next.archivedProjects].find(row => row.id === project.id);
            if (old) old.chatIds = unique([...old.chatIds, ...chatIds]);
            else next[section].push(localProject(project, chatIds));
            next.projectOwners[project.id] = unique([...(next.projectOwners[project.id] || []), source.owner]);
            if (previous.manualOrder.projects[project.id]) next.manualOrder.projects[project.id] = true;
          }
          const known = new Set(next.rows.map(row => row.id));
          for (const row of previous.rows) {
            const id = migrationId(row.id);
            if (fresh.has(id) && !known.has(id) && !localHistory.records.get(id).deleted) {
              next.rows.push(localSnapshot({ ...row, id })); known.add(id);
            }
          }
        }
        recoverScopedRows(next, fresh, scopedKeys);
        // Record even ungrouped IDs so later unpin/remove operations cannot be
        // undone by an obsolete account snapshot during another account's login.
        next.migratedIds = unique([...next.migratedIds, ...fresh]);
        const value = JSON.stringify({ ...normalized(next), migratedIds: next.migratedIds, projectOwners: next.projectOwners });
        storage.setItem(sharedKey, value);
        shared = JSON.parse(value); sharedRaw = value;
      } else if (referencesChanged) {
        storage.setItem(sharedKey, canonicalValue); sharedRaw = canonicalValue;
      }
      const rows = new Map(shared.rows.map(row => [row.id, row]));
      for (const [id, row] of localHistory.rows) if (rows.has(id)) {
        const layout = rows.get(id);
        rows.set(id, { ...row, ...(layout.sidebarOrderOnly ? { sidebarOrderOnly: true } : {}),
          ...(layout.sidebarPlacementExplicit ? { sidebarPlacementExplicit: true } : {}),
          ...(layout.sidebarOrderAt ? { sidebarOrderAt: layout.sidebarOrderAt } : {}) });
      }
      const visibleRows = [...rows.values()].filter(row => {
        const record = localHistory.records.get(row.id);
        return record && !record.archived && !record.deleted;
      });
      const merged = { ...account, rows: [...visibleRows, ...account.rows.filter(row => !canonical(row.id))],
        pins: orderedIds(shared.pins, account.pins), recent: orderedIds(shared.recent, account.recent),
        manualOrder: { recent: shared.manualOrder.recent || account.manualOrder.recent,
          projects: { ...account.manualOrder.projects, ...shared.manualOrder.projects },
          projectOrder: unique([...shared.manualOrder.projectOrder, ...account.manualOrder.projectOrder]) },
        collapsed: shared.collapsed };
      for (const section of ['projects', 'archivedProjects']) {
        const locals = new Map(shared[section].map(project => [project.id, project]));
        const allShared = new Set([...shared.projects, ...shared.archivedProjects].map(project => project.id));
        merged[section] = [...locals.values()].map(project => {
          const privateProject = [...account.projects, ...account.archivedProjects].find(row => row.id === project.id);
          return { ...project, businessProjectId: privateProject?.businessProjectId || '',
            ...applicationFields(privateProject), chatIds: orderedIds(project.chatIds, privateProject?.chatIds) };
        });
        for (const project of account[section]) if (!allShared.has(project.id) && !shared.projectOwners[project.id])
          merged[section].push({ ...project, chatIds: remoteIds(project.chatIds) });
      }
      merged.projects = orderedProjects(merged.projects, merged.manualOrder.projectOrder);
      return normalized(merged);
    }
    function accountState(account) {
      if (!enabled() || !shared) return account;
      const projects = account.projects.filter(project => !shared.projectOwners[project.id] || !owns(project.id));
      for (const project of shared.projects) if (owns(project.id)) {
        const previous = [...account.projects, ...account.archivedProjects].find(row => row.id === project.id);
        projects.push({ ...previous, ...project, businessProjectId: previous?.businessProjectId || '',
          ...applicationFields(previous), chatIds: orderedIds(project.chatIds, previous?.chatIds) });
      }
      return normalized({ ...account, projects });
    }
    function write(next, account, { localProjectId = '', remoteProjectId = '' } = {}) {
      const sharedIds = new Set([...shared.projects, ...shared.archivedProjects].map(project => project.id));
      if (localProjectId) sharedIds.add(localProjectId);
      const local = { ...next, pins: localIds(next.pins), recent: localIds(next.recent),
        rows: next.rows.filter(row => canonical(row.id)).map(row => localSnapshot({ ...row, id: canonical(row.id) })),
        migratedIds: shared.migratedIds, projectOwners: copy(shared.projectOwners) };
      const privateState = { ...next, pins: unique(next.pins), recent: unique(next.recent),
        rows: next.rows.filter(row => !canonical(row.id)) };
      for (const section of ['projects', 'archivedProjects']) {
        local[section] = []; privateState[section] = [];
        for (const project of next[section]) {
          const ids = localIds(project.chatIds);
          const useLocal = sharedIds.has(project.id) || ids.length > 0;
          if (useLocal) {
            local[section].push(localProject(project, ids));
            if (!local.projectOwners[project.id]) local.projectOwners[project.id] = sourceOwner(key) ? [key] : [];
            if (remoteProjectId === project.id && sourceOwner(key)) local.projectOwners[project.id] = unique([...local.projectOwners[project.id], key]);
            const prior = [...account.projects, ...account.archivedProjects].find(row => row.id === project.id);
            if (prior || local.projectOwners[project.id].includes(key) || localProjectId === project.id && project.businessProjectId)
              privateState[section].push(prior && !local.projectOwners[project.id].includes(key) && localProjectId !== project.id
                ? prior : { ...project, chatIds: unique(project.chatIds) });
          } else privateState[section].push(project);
        }
      }
      const projectIds = new Set([...local.projects, ...local.archivedProjects].map(project => project.id));
      const knownIds = new Set([...projectIds, ...privateState.projects.map(project => project.id),
        ...privateState.archivedProjects.map(project => project.id)]);
      const projectOrder = local.manualOrder.projectOrder.filter(id => knownIds.has(id));
      local.manualOrder = { ...local.manualOrder,
        projects: Object.fromEntries(Object.entries(local.manualOrder.projects).filter(([id]) => projectIds.has(id))),
        projectOrder };
      privateState.manualOrder = { ...privateState.manualOrder, projectOrder };
      const localValue = JSON.stringify({ ...normalized(local), migratedIds: local.migratedIds, projectOwners: local.projectOwners });
      const accountValue = JSON.stringify(normalized(privateState));
      const priorAccount = storage.getItem(key);
      const accountChanged = !!sourceOwner(key) && accountValue !== priorAccount;
      if (accountChanged) storage.setItem(key, accountValue);
      try { if (localValue !== sharedRaw) storage.setItem(sharedKey, localValue); }
      catch (error) {
        // A failed second write must not leave a half-applied account layout.
        if (accountChanged) {
          if (priorAccount === null) storage.removeItem(key); else storage.setItem(key, priorAccount);
        }
        throw error;
      }
      shared = JSON.parse(localValue); sharedRaw = localValue;
      return { account: normalized(privateState), raw: accountChanged ? accountValue : priorAccount };
    }
    function applyRemote(project, account) {
      const nextAccount = copy(account);
      applyProjectUpdate(nextAccount.projects, project);
      if (shared.projectOwners[project.id] && !owns(project.id)) {
        // Matching IDs in another account's directory do not grant ownership
        // of this device's group or its native conversation membership.
        const raw = JSON.stringify(normalized(nextAccount));
        storage.setItem(key, raw);
        return { account: normalized(nextAccount), raw };
      }
      const next = read(nextAccount);
      applyProjectUpdate(next.projects, project);
      return write(next, nextAccount, { remoteProjectId: project.id });
    }
    return { enabled, read, write, accountState, applyRemote };
  }
  function create({ storage, key, deviceStorage, legacyPins = [], writable = true, migrate, onChange, deferSendWrites = false }) {
    let raw = null, state = normalized({ pins: legacyPins }), initialized = false, readError = null;
    let accountState = state;
    const device = createDevicePartition(deviceStorage, key);
    let visibleRows = [], sourceRows = [], displayReferences;
    // Shared project entries can retain task identities for desktop cloud projections.
    // Resolve only an unambiguous projection, never titles or unrelated native chats.
    function referenceMap(rows, includeSource = true) {
      const byId = new Map(rows.map(row => [String(row.id), row]));
      const tasks = new Map();
      for (const row of byId.values()) {
        if (row.cloud !== true && !String(row.id).startsWith('cloud-sync-')) continue;
        for (const task of unique([row.taskId, ...(Array.isArray(row.taskIds) ? row.taskIds : [])])) {
          const candidates = tasks.get(task) || new Set();
          candidates.add(row); tasks.set(task, candidates);
        }
      }
      for (const [task, candidates] of tasks) if (candidates.size === 1) {
        for (const id of ['cloud-task:' + task, 'task:' + task])
          if (!byId.has(id)) byId.set(id, [...candidates][0]);
      }
      if (includeSource) for (const [alias, row] of sourceDisplayAliases(sourceRows)) byId.set(alias, row);
      return byId;
    }
    function references(ids, items = [], includeSource = true) {
      const result = new Set(ids);
      const map = referenceMap([...state.rows, ...visibleRows, ...items], includeSource);
      const resolved = new Set([...result].map(id => map.get(id)?.id).filter(Boolean));
      for (const [id, row] of map) if (resolved.has(row.id)) result.add(id);
      return result;
    }
    const observedTimes = new Map(), sends = sendTimes(storage, key, deferSendWrites);
    let newestAt = 0;
    function observedAt(row) {
      const key = row._uiKey || row.id || row.localId, value = createdAt(row);
      if (!observedTimes.has(key) && value > 0) observedTimes.set(key, value);
      // A legacy row may expose only a mutable transcript time. Once we
      // have a user send, that receipt takes priority even after reload.
      return sends.get(row.id) || observedTimes.get(key) || 0;
    }
    function stableNewestFirst(rows) {
      // Capture before sorting: comparator invocation order must not determine
      // where aliases or equal-time rows appear. Metadata refresh is not creation.
      rows.forEach(row => { newestAt = Math.max(newestAt, observedAt(row)); });
      return rows.slice().sort((a, b) => observedAt(b) - observedAt(a));
    }
    function refresh() {
      try {
        let latest = storage.getItem(key);
        if (!initialized && latest === null && migrate) {
          const previous = migrate();
          if (previous !== null) {
            const parsed = JSON.parse(previous);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
                (parsed.version !== undefined && parsed.version !== 1)) throw Error('Invalid previous sidebar state');
            const current = storage.getItem(key);
            latest = current !== null ? current : JSON.stringify(normalized(parsed));
            if (current === null) storage.setItem(key, latest); // Keep the source intact, including on failure.
          }
        }
        if (!initialized || latest !== raw) {
          const parsed = latest !== null ? JSON.parse(latest) : initialized ? {} : { pins: legacyPins };
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
            (parsed.version !== undefined && parsed.version !== 1)) throw Error('Invalid sidebar state');
          accountState = normalized(parsed); raw = latest; initialized = true;
        }
        state = device.read(accountState);
        readError = null;
      } catch (_) {
        readError = Error('项目分组数据暂时无法读取，原数据已保留。请重新打开客户端后重试');
      }
    }
    refresh();
    function commit(change, options) {
      if (!writable && !device.enabled()) throw Error('登录后即可整理会话');
      refresh();
      if (readError) throw readError;
      const next = copy(state);
      change(next);
      const normalizedNext = normalized(next);
      const held = new Set([...normalizedNext.pins, ...normalizedNext.recent,
        ...normalizedNext.projects.flatMap(p => p.chatIds), ...normalizedNext.archivedProjects.flatMap(p => p.chatIds)]);
      const retained = references(held, normalizedNext.rows);
      normalizedNext.rows = normalizedNext.rows.filter(row => retained.has(row.id));
      // Remember is called on every repaint, including the one after project
      // sync. An unchanged snapshot must not enqueue another sync.
      if (options?.remember && JSON.stringify(normalizedNext.rows) === JSON.stringify(state.rows)) return;
      if (device.enabled()) {
        const result = device.write(normalizedNext, accountState, options);
        accountState = result.account; raw = result.raw;
        state = device.read(accountState);
      } else {
        const value = JSON.stringify(normalizedNext);
        if (value !== raw) storage.setItem(key, value); // Failure leaves the previous state intact.
        state = accountState = normalizedNext; raw = value;
      }
      if (!options?.activityOrder) onChange?.();
    }
    // A drop sets the position until the next accepted turn in that section.
    // Clear the persisted flag once, including legacy account/device layouts.
    // No project membership changed, so this must not trigger a Hub sync.
    function resumeActivityOrder(target, firstProject) {
      const manual = state.manualOrder;
      if (!manual.recent && !Object.keys(manual.projects).length) return false;
      // Reuse the display aliases, including cloud-task references, on repeated sends.
      const byId = displayReferences || referenceMap(state.rows);
      const current = byId.get(target)?.id || target;
      const contains = id => id === current || byId.get(id)?.id === current;
      let projectId = state.projects.find(p => p.chatIds.some(contains))?.id;
      if (!projectId) {
        if (state.pins.some(contains) || state.archivedProjects.some(p => p.chatIds.some(contains))) return false;
        // First-send acceptance can arrive before the sidebar files the chat.
        if (firstProject && !placementReferences(state).has(current)) projectId = firstProject;
      }
      if (!(projectId ? manual.projects[projectId] : manual.recent)) return false;
      commit(next => {
        if (projectId) {
          delete next.manualOrder.projects[projectId];
          return;
        }
        next.manualOrder.recent = false;
        // Retire the old drop anchors before a future drag captures the list.
        // Keep explicit membership so late project filing cannot reclaim a chat.
        const recent = references(next.recent, next.rows);
        for (const row of next.rows) if (recent.has(row.id) && !row.sidebarOrderOnly) {
          row.sidebarOrderOnly = true;
          row.sidebarPlacementExplicit = true;
          delete row.sidebarOrderAt;
        }
      }, { activityOrder: true });
      return true;
    }
    function recentOrder(rows, previous) {
      const ids = unique(rows.filter(row => row.id && !row.pending).map(row => String(row.id)));
      const visible = new Set(ids), map = referenceMap(visibleRows), stored = new Map();
      const identity = id => map.get(id)?.id || id;
      for (const id of previous) {
        const key = identity(id);
        if (!stored.has(key)) stored.set(key, []);
        stored.get(key).push(id);
      }
      const hidden = new Map();
      let anchor = '';
      for (const id of previous) {
        const key = identity(id);
        if (visible.has(key)) anchor = key;
        else {
          if (!hidden.has(anchor)) hidden.set(anchor, []);
          hidden.get(anchor).push(id);
        }
      }
      // Keep the displayed order, including history inserted between known rows.
      // New leading rows precede unloaded older references; hidden pins keep an anchor.
      const firstKnown = ids.findIndex(id => stored.has(id)), head = firstKnown < 0 ? ids.length : firstKnown;
      const result = ids.slice(0, head);
      result.push(...(hidden.get('') || []));
      for (const id of ids.slice(head)) result.push(...(stored.get(id) || [id]), ...(hidden.get(id) || []));
      return unique(result);
    }
    function orderOnlyReferences(next) {
      return references(next.rows.filter(row => row.sidebarOrderOnly).map(row => row.id), next.rows);
    }
    function placementReferences(next) {
      const orderOnly = orderOnlyReferences(next);
      const explicit = references(next.rows.filter(row => row.sidebarPlacementExplicit).map(row => row.id), next.rows);
      return references(next.recent.filter(id => !orderOnly.has(id) || explicit.has(id)), next.rows);
    }
    function recentItems(rows, saved, orderOnly) {
      const known = new Set(saved.map(row => row.id)), visible = new Set(rows.map(row => row.id));
      const undated = new Set(rows.filter(row => !known.has(row.id) && !observedAt(row)));
      // A saved return position must not freeze untouched history or promote a late page.
      const automatic = stableNewestFirst(rows.filter(row => !undated.has(row) && (!known.has(row.id) || orderOnly.has(row.id))));
      const positions = new Map(automatic.map((row, index) => [row.id, index]));
      const metadata = referenceMap(state.rows), buckets = new Map();
      const legacyAt = Math.max(0, ...saved.map(observedAt));
      const lastAutomatic = saved.findLastIndex(row => positions.has(row.id));
      let anchor = -1, previous = -1;
      for (const [index, row] of saved.entries()) {
        if (orderOnly.has(row.id)) {
          if (positions.has(row.id)) anchor = positions.get(row.id);
        } else if (visible.has(row.id)) {
          const cutoff = metadata.get(row.id)?.sidebarOrderAt || legacyAt;
          // New creations after the manual choice can still enter ahead of its anchor.
          let low = 0, high = automatic.length;
          while (low < high) {
            const middle = (low + high) >>> 1;
            if (observedAt(automatic[middle]) > cutoff) low = middle + 1;
            else high = middle;
          }
          // A manual tail stays at the tail even if its former automatic neighbor moves.
          const tail = lastAutomatic >= 0 && index > lastAutomatic ? automatic.length - 1 : anchor;
          const at = Math.max(tail, low - 1, previous);
          if (!buckets.has(at)) buckets.set(at, []);
          buckets.get(at).push(row); previous = at;
        }
      }
      return [...undated, ...(buckets.get(-1) || []), ...automatic.flatMap((row, index) => [row, ...(buckets.get(index) || [])])];
    }
    function saveRecentOrder(next, rows) {
      const known = references(next.recent, rows);
      next.recent = recentOrder(rows, next.recent);
      // Capturing a neighbor's order is not an explicit choice of its project.
      remember(next, rows.map(row => known.has(row.id) ? row : { ...row, sidebarOrderOnly: true }));
    }
    function explicitPlacement(next, same, order = true) {
      const cutoff = order ? Math.max(0, ...visibleRows.map(observedAt), ...next.rows.map(observedAt)) : 0;
      for (const row of next.rows) if (same.has(row.id)) {
        if (order) {
          delete row.sidebarOrderOnly; delete row.sidebarPlacementExplicit;
          if (cutoff > 0) row.sidebarOrderAt = cutoff;
        } else row.sidebarPlacementExplicit = true;
      }
    }
    function remember(next, items) {
      const rows = new Map(next.rows.map(row => [row.id, row]));
      const held = new Set([...next.pins, ...next.recent, ...next.projects.flatMap(p => p.chatIds),
        ...next.archivedProjects.flatMap(p => p.chatIds)]);
      const retained = references(held, items);
      for (const row of items || []) if (row?.id && retained.has(String(row.id))) rows.set(String(row.id),
        snapshot({ ...rows.get(String(row.id)), ...row }));
      next.rows = [...rows.values()];
    }
    function forgetMany(ids, { preserveArchivedProjects = false, preserveProjectIds = [] } = {}) {
      // Removing native history must retain organization of its independent account record.
      const removed = references(unique(ids), [], false);
      if (!removed.size) return true;
      const preserved = new Set(unique(preserveProjectIds));
      commit(next => {
        next.pins = next.pins.filter(id => !removed.has(id));
        next.recent = next.recent.filter(id => !removed.has(id));
        for (const project of [...next.projects.filter(project => !preserved.has(project.id)),
          ...(preserveArchivedProjects ? [] : next.archivedProjects)]) {
          project.chatIds = project.chatIds.filter(id => !removed.has(id));
        }
      });
      if (!preserveArchivedProjects && writable) sends.forget(removed);
      return true;
    }
    function view(items) {
      refresh();
      sends.refresh();
      newestAt = 0;
      items = (items || []).filter(row => row && !retiredRequirementView(row.id));
      sourceRows = items;
      const current = new Map((items || []).filter(row => row?.id).map(row => [String(row.id), row]));
      let rows = [...(items || []).filter(Boolean), ...state.rows.filter(row =>
        !current.has(row.id) && visibleSavedRow(row))];
      visibleRows = rows;
      const byId = referenceMap(rows);
      displayReferences = byId;
      rows = [...new Map(rows.map(row => byId.get(String(row.id))).filter(Boolean).map(row => [row.id, row])).values()];
      const resolve = ids => [...new Map(ids.map(id => byId.get(id)).filter(Boolean).map(row => [row.id, row])).values()];
      const projectOwners = new Map();
      for (const project of [...state.projects, ...state.archivedProjects]) for (const id of project.chatIds) {
        const row = byId.get(id);
        if (row && (!projectOwners.has(row.id) || id === row.id)) projectOwners.set(row.id, project.id);
      }
      const allocated = references([...state.pins, ...state.projects.flatMap(p => p.chatIds),
        ...state.archivedProjects.flatMap(p => p.chatIds)]);
      const recent = rows.filter(row => !allocated.has(String(row.id)));
      const orderOnly = orderOnlyReferences(state);
      const placed = placementReferences(state);
      const displayedRecent = state.manualOrder.recent
        ? recentItems(recent, resolve(state.recent), orderOnly)
        : stableNewestFirst(recent);
      return { projects: state.projects.map(p => {
        const items = resolve(p.chatIds).filter(row => projectOwners.get(row.id) === p.id);
        return { ...copy(p), items: state.manualOrder.projects[p.id] ? items : stableNewestFirst(items) };
      }),
        pinned: resolve(state.pins),
        recent: displayedRecent, manualOrder: normalizedManualOrder(state.manualOrder), collapsed: state.collapsed,
        hasPlacement(id) {
          const currentId = localHistoryId(id) || id;
          return allocated.has(currentId) || placed.has(currentId);
        } };
    }
    return {
      applyRemoteProject(project) {
        const callback = onChange; onChange = null;
        try {
          refresh(); if (readError) throw readError;
          if (device.enabled()) {
            const result = device.applyRemote(project, accountState);
            accountState = result.account; raw = result.raw; state = device.read(accountState);
            return;
          }
          commit(next => applyProjectUpdate(next.projects, project));
        } finally { onChange = callback; }
      },
      view, get: () => { refresh(); return copy(state); },
      flushSends: sends.flush,
      recordSend(id, at, onRecorded, firstProject) {
        if (!writable || !id) return false;
        refresh();
        const target = localHistoryId(id) || id;
        const change = sends.record(target, at);
        if (!change) return false;
        // Resuming time order can move several rows. Late or tied receipts,
        // evictions and changes from another window also need the full sort.
        const resumed = resumeActivityOrder(target, firstProject);
        const newest = !resumed && change.single && at > newestAt;
        newestAt = Math.max(newestAt, at);
        onRecorded?.(newest ? target : null);
        return true;
      },
      getAccount: () => { refresh(); return copy(device.accountState(accountState)); },
      cloudProjectMembers(ids, confirmed = []) {
        refresh();
        const known = new Map([...state.rows, ...visibleRows].map(row => [row.id, row]));
        const accepted = new Set(confirmed);
        return unique(ids.map(id => {
          if (accepted.has(id)) return id;
          const row = known.get(id);
          if (row?.cloud !== true || row.cached || !row.taskId) return '';
          return 'cloud-task:' + row.taskId;
        }));
      },
      remember: items => { if (writable || device.enabled()) commit(next => remember(next, items), { remember: true }); },
      recordAppChat(appId, name, row, appIcon) {
        appId = String(appId || '').trim();
        const id = String(row?.id || '').trim();
        if (!appId || appId.length > 512 || !id || id.length > 512) throw Error('应用或会话标识无效');
        commit(next => {
          let p = next.projects.find(item => item.appId === appId);
          if (!p) {
            p = { id: 'project-' + (global.crypto?.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2)),
              appId, name: '', folders: [], businessProjectId: '', collapsed: false, chatIds: [], createdAt: Date.now() };
            next.projects.push(p);
          }
          p.name = String(name || '应用').trim().slice(0, 120);
          if (appIcon !== undefined) p.appIcon = applicationIcon(appIcon);
          if (!p.chatIds.includes(id)) {
            next.projects.forEach(q => { q.chatIds = q.chatIds.filter(value => value !== id); });
            next.archivedProjects.forEach(q => { q.chatIds = q.chatIds.filter(value => value !== id); });
            next.recent = next.recent.filter(value => value !== id);
            p.chatIds.push(id);
          }
          p.lastChatId = id;
          const previous = next.rows.find(item => item.id === id);
          remember(next, [{ ...row, createdAt: previous?.createdAt || row.createdAt || Date.now() }]);
          explicitPlacement(next, references([id], [row]));
        });
      },
      saveProject({ id, name, folders = [], businessProjectId }) {
        name = String(name || '').replace(/\s+/g, ' ').trim();
        if (!name || [...name].length > 80) throw Error(name ? '项目名称最多 80 个字' : '请输入项目名称');
        if (folders.some(folder => typeof folder !== 'string' || !folder.trim())) throw Error('文件夹无效，请重新选择');
        const editing = !!id;
        id = id || 'project-' + (global.crypto?.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2));
        commit(next => {
          if (next.projects.some(p => !p.appId && p.id !== id && p.name.toLocaleLowerCase() === name.toLocaleLowerCase())) throw Error('已有同名项目，请换一个名称');
          const p = next.projects.find(p => p.id === id);
          if (editing && !p) throw Error('项目已被移除，请重新创建');
          const association = businessProjectId === undefined ? p?.businessProjectId || '' : String(businessProjectId || '').slice(0,120);
          if (p) Object.assign(p, { name, folders: unique(folders), businessProjectId: association });
          else next.projects.push({ id, name, folders: unique(folders), businessProjectId: association, collapsed: false, chatIds: [], createdAt: Date.now() });
          next.collapsed = false;
        }, { localProjectId: id });
        return id;
      },
      archiveProject(id) { commit(next => {
        const p = next.projects.find(item => item.id === id);
        if (!p) throw Error('项目已被归档或移除，请刷新后重试');
        next.projects = next.projects.filter(item => item.id !== id);
        next.archivedProjects = [...next.archivedProjects.filter(item => item.id !== id), {
          ...p, chatIds: [...p.chatIds], createdAt: Number(p.createdAt) || Date.now(), archivedAt: Date.now(),
        }];
      }); },
      restoreProject(id) { commit(next => {
        const p = next.archivedProjects.find(item => item.id === id);
        if (!p) throw Error('归档项目不存在或已恢复');
        next.archivedProjects = next.archivedProjects.filter(item => item.id !== id);
        next.projects.push({ id: p.id, name: p.name, ...applicationFields(p), businessProjectId: p.businessProjectId || '', folders: [...p.folders], collapsed: !!p.collapsed, chatIds: [...p.chatIds], createdAt: Number(p.createdAt) || 0 });
      }); },
      permanentlyDeleteProject(id) { commit(next => {
        const p = next.archivedProjects.find(item => item.id === id);
        if (!p) throw Error('归档项目不存在或已删除');
        next.archivedProjects = next.archivedProjects.filter(item => item.id !== id);
        next.rows = next.rows.filter(row => !p.chatIds.includes(row.id));
      }); },
      removeProject(id) { commit(next => {
        const p = next.projects.find(p => p.id === id);
        if (!p) return;
        next.recent = unique([...p.chatIds, ...next.recent]);
        explicitPlacement(next, references(p.chatIds));
        next.projects = next.projects.filter(p => p.id !== id);
      }); },
      restoreChat(id) { commit(next => {
        const wanted = String(id || '');
        if (!wanted) return;
        const same = references([wanted]);
        next.pins = next.pins.filter(value => !same.has(value));
        next.projects.forEach(p => { p.chatIds = p.chatIds.filter(value => !same.has(value)); });
        next.archivedProjects.forEach(p => { p.chatIds = p.chatIds.filter(value => !same.has(value)); });
        next.recent = unique([wanted, ...next.recent]);
        explicitPlacement(next, same);
      }); },
      collapse(id) { commit(next => {
        if (!id) next.collapsed = !next.collapsed;
        else { const p = next.projects.find(p => p.id === id); if (p) p.collapsed = !p.collapsed; }
      }); },
      /*
       * Toggle pins without changing project ownership. Unowned conversations return to recent
       * ordering while preserving snapshot retention rules.
       */
      togglePin(id, row, items) {
        const visible = view(items || (row ? [...sourceRows.filter(item => item.id !== row.id), row] : sourceRows));
        commit(next => {
          id = String(id || '');
          if (!id) return;
          const same = references([id], row ? [row] : []);
          const inProject = [...next.projects, ...next.archivedProjects].some(p => p.chatIds.some(value => same.has(value)));
          if (next.pins.some(value => same.has(value))) {
            next.pins = next.pins.filter(value => !same.has(value));
            // Legacy pins may have no return slot; keep other rows in order.
            if (!inProject && !next.recent.some(value => same.has(value)))
              next.recent = unique([id, ...next.recent]);
          } else {
            if (!inProject && visible.recent.some(item => same.has(item.id))) {
              saveRecentOrder(next, visible.recent);
            }
            next.pins = unique([...next.pins, id]);
          }
          if (row?.id === id) remember(next, [row]);
          explicitPlacement(next, same, false);
        });
      },
      /* Assign new conversations to projects before they appear in the list, preserving existing pins. */
      fileChat(id, projectId, row, { ifUnassigned = false } = {}) {
        id = String(id || '');
        if (!id) return false;
        // Delayed native receipts can name a child that joined the public chat after its first send.
        if (ifUnassigned) {
          id = localHistoryId(id) || id;
          if (row && row.id !== id) row = { ...row, id };
        }
        let filed = false;
        commit(next => {
          const same = references([id], row ? [row] : []);
          const p = next.projects.find(item => item.id === projectId);
          if (ifUnassigned) {
            // Explicit moves to Recent or Pinned and archived memberships outrank a late receipt.
            const placed = placementReferences(next);
            const assigned = [...next.pins, ...placed, ...next.projects.flatMap(q => q.chatIds),
              ...next.archivedProjects.flatMap(q => q.chatIds)].some(value => same.has(value));
            if (!p || assigned) { filed = true; return; }
          }
          if (!p) throw Error('项目已被移除，请刷新后重试');
          if (p.chatIds.some(value => same.has(value))) { filed = true; return; }
          next.recent = next.recent.filter(value => !same.has(value));
          next.projects.forEach(q => { q.chatIds = q.chatIds.filter(value => !same.has(value)); });
          next.archivedProjects.forEach(q => { q.chatIds = q.chatIds.filter(value => !same.has(value)); });
          p.chatIds.push(id);
          p.collapsed = false;
          if (row && row.id) remember(next, [row]);
          explicitPlacement(next, same);
          filed = true;
        });
        return filed;
      },
      /* Manual project ordering (drag): projects absent from the list keep their relative order. */
      reorderProjects(dragOrder) { commit(next => {
        const wanted = unique((dragOrder || []).map(String));
        if (!wanted.length) return;
        const map = new Map(next.projects.map(p => [p.id, p]));
        const ordered = wanted.map(id => map.get(id)).filter(Boolean);
        const rest = next.projects.filter(p => !wanted.includes(p.id));
        next.projects = [...ordered, ...rest];
        // The full sequence is persisted so rebuilds (restart, sync, another
        // window) restore the dragged order instead of re-applying heuristics.
        next.manualOrder = normalizedManualOrder({ ...next.manualOrder,
          projectOrder: [...ordered.map(p => p.id), ...rest.map(p => p.id)] });
      }); },
      /*
       * Menus omit beforeId: Recent defaults to the front, other groups to the end.
       * Drops always supply a position: an ID means before that row, and an empty
       * string explicitly means the tail. Keep those two no-neighbor intents distinct.
       */
      move(item, target, beforeId, items) {
        if (!item?.id || item.pending) throw Error('会话建立后即可移动');
        const id = String(item.id);
        if (id === beforeId) return;
        const visible = view(items);
        const same = references([id], [item]);
        const projectIds = visible.projects.find(p => p.id === target)?.items.map(row => String(row.id)) || [];
        const map = referenceMap(visibleRows), before = references([beforeId]);
        // Sorting a neighbor must not persist a source's display identity into an account group.
        const storedOrder = (ids, prior) => ids.flatMap(id => {
          const stored = prior.filter(value => map.get(value)?.id === id);
          return stored.length ? stored : [id];
        });
        commit(next => {
          if (!['recent', 'pinned'].includes(target) && !next.projects.some(p => p.id === target)) throw Error('项目已移除，请重新选择');
          next.pins = next.pins.filter(v => !same.has(v));
          saveRecentOrder(next, visible.recent);
          if (target !== 'pinned') next.recent = next.recent.filter(v => !same.has(v));
          next.projects.forEach(p => { p.chatIds = p.chatIds.filter(v => !same.has(v)); });
          const p = next.projects.find(p => p.id === target);
          // The first drag starts from the activity-sorted view, not the older
          // membership insertion order. Preserve hidden references at the end.
          if (p) p.chatIds = unique([...storedOrder(projectIds, p.chatIds), ...p.chatIds]).filter(v => !same.has(v));
          const list = p ? p.chatIds : target === 'pinned' ? next.pins : next.recent;
          const at = list.findIndex(value => before.has(value));
          list.splice(at >= 0 ? at : target === 'recent' && beforeId == null ? 0 : list.length, 0, id);
          next.manualOrder = normalizedManualOrder(next.manualOrder);
          if (target === 'recent') next.manualOrder.recent = true;
          else if (p) next.manualOrder.projects[p.id] = true;
          if (p) { p.collapsed = false; next.collapsed = false; }
          remember(next, [item]);
          explicitPlacement(next, same, target !== 'pinned');
        });
      },
      forget(id) { return forgetMany([id]); },
      forgetMany,
    };
  }

  function projectSync({store, api, storage, key, current = () => true, changed = () => {}, error = () => {}}) {
    const checkpointKey = key + ':sync';
    let busy = false, pending = false, applying = false;
    let confirmed = [];
    // Only the authenticated cloud directory or a runtime cloud projection can
    // establish a transferable member. Native IDs and group names stay local.
    const members = ids => store.cloudProjectMembers?.(unique(ids), confirmed) || [];
    const remoteShape = row => row && !row.deleted ? { ...row,
      chatIds: unique(row.chatIds).filter(id => /^cloud-task:[^\s]+$/.test(id)) } : null;
    const shape = row => {
      const chatIds = row && !row.deleted ? members(row.chatIds) : [];
      return chatIds.length ? {name: row.name, chatIds, deleted: false} : null;
    };
    const digest = row => JSON.stringify(shape(row));
    async function run() {
      if (applying || !current() || !api.conversationProjects) return;
      if (busy) { pending = true; return; }
      busy = true;
      try {
        do {
        pending = false;
        const checkpoints = JSON.parse(storage.getItem(checkpointKey) || '{}');
        const reply = await api.conversationProjects();
        if (!current()) return;
        const remote = new Map(reply.items.map(row => [row.id, row]));
        confirmed = unique([...reply.items.flatMap(row => remoteShape(row)?.chatIds || []),
          ...Object.values(checkpoints).filter(value => value.version === 2)
            .flatMap(value => JSON.parse(value.hash)?.chatIds || [])]);
        const getAccount = () => store.getAccount ? store.getAccount() : store.get();
        const local = new Map(getAccount().projects.filter(row => !row.appId).map(row => [row.id, row]));
        const ids = [...new Set([...local.keys(), ...remote.keys(), ...Object.keys(checkpoints)])];
        const directoryRevision = reply.directoryRevision;
        const atomic = typeof directoryRevision === 'string' && !!api.saveConversationProjects;
        const plan = id => {
          const here = getAccount().projects.find(row => row.id === id && !row.appId);
          const there = remote.get(id), saved = checkpoints[id];
          const hash = digest(here);
          // Older checkpoints include native membership. Compare their cloud
          // projection without erasing the recoverable local layout.
          const savedHash = saved && saved.version !== 2 ? digest(JSON.parse(saved.hash)) : saved?.hash;
          const dirty = saved ? hash !== savedHash : !!shape(here) && !there;
          let edit = null;
          if (dirty) {
            const body = shape(here) || {name: saved.name, chatIds: [], deleted: true};
            const revision = saved?.revision || 0;
            // A batch can commit before the caller loses its response.
            const alreadySaved = atomic && there?.revision > revision &&
              (body.deleted ? there.deleted : !there.deleted && body.name === there.name &&
                JSON.stringify(body.chatIds) === JSON.stringify(there.chatIds));
            if (!alreadySaved) edit = {id, ...body, revision};
          }
          return {here, there, saved, hash, edit};
        };
        const edits = ids.map(plan).filter(entry => entry.edit);
        const committed = new Set();
        const confirm = ({edit: body, hash}, updated) => {
          checkpoints[body.id] = {version: 2, revision: updated.revision, hash, name: updated.name || body.name};
          remote.set(body.id, updated);
        };
        if (atomic && edits.length) {
          const result = await api.saveConversationProjects(directoryRevision, edits.map(entry => entry.edit));
          if (!current()) return;
          const items = Array.isArray(result?.items) ? result.items : [];
          const replies = new Map(items.map(row => [row?.id, row]));
          if (items.length !== edits.length || edits.some(({edit}) =>
            replies.get(edit.id)?.revision !== edit.revision + 1)) {
            throw Error('项目同步结果不完整，请刷新后重试');
          }
          for (const entry of edits) {
            confirm(entry, replies.get(entry.edit.id));
            committed.add(entry.edit.id);
          }
          storage.setItem(checkpointKey, JSON.stringify(checkpoints));
        }
        for (const id of ids) {
          if (!current()) return;
          const entry = plan(id);
          const {here, there, saved, edit} = entry;
          if (committed.has(id) || (atomic && edit)) {
            // A local edit during the batch belongs to a subsequent snapshot.
            if (edit) pending = true;
            continue;
          }
          if (edit) {
            const body = {...edit};
            delete body.id;
            const updated = await api.saveConversationProject(id, body);
            if (!current()) return;
            confirm(entry, updated);
          } else if (there) {
            const projected = remoteShape(there);
            if (!saved && shape(here) && digest(here) !== digest(projected)) {
              throw Error('项目在另一台设备也有改动，原分组已保留，请在项目中确认后重试');
            }
            const localIds = (here?.chatIds || []).filter(id => !members([id]).length);
            const chatIds = unique([...localIds, ...(projected?.chatIds || [])]);
            const retained = !projected?.chatIds.length && here && (!shape(here) || localIds.length);
            applying = true;
            try { store.applyRemoteProject({...there, ...(retained ? {name: here.name} : {}),
              chatIds, deleted: !projected?.chatIds.length && !retained}); }
            finally { applying = false; }
            checkpoints[id] = {version: 2, revision: there.revision, hash: digest(projected), name: there.name};
            changed();
          }
          storage.setItem(checkpointKey, JSON.stringify(checkpoints));
        }
        } while (pending && current());
      } catch (e) { if (current()) error(e); }
      finally { busy = false; }
    }
    return {run};
  }
  const localHistoryId = id => localHistory?.aliases.get(String(id || '')) || '';
  const localHistoryRevision = workspace => localHistory?.workspace === workspace ? localHistory.revision : -1;
  global.WorkspaceSidebarState = { create, normalized, storageKey, sendTimesKey, accountOptions, projectSync, setLocalHistory,
    clearLocalHistory() { localHistory = null; }, localHistoryId, localHistoryRevision };
})(window);
