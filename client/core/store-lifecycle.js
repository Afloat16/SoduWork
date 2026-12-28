/* Task loading and connection recovery. Only this renderer's verified snapshot
   survives a transport failure; account/Hub/device changes still discard it. */
(function (global) {
  'use strict';
  const LS_CFG = 'soduwork_work_cfg_v5', LS_CFG_PENDING = LS_CFG + '_sync_pending';
  const LS_CFG_LOCALE = LS_CFG + '_locale', LS_CFG_LOCALE_EXPLICIT = LS_CFG_LOCALE + '_explicit';
  const LS_CFG_LOCALE_SOURCE = LS_CFG_LOCALE + '_source';
  const SUPPORTED_LOCALES = new Set(['zh-CN', 'en-US', 'ja-JP', 'ko-KR']);
  const CFG_SERVER_OWNED = ['modelProviders'];
  const stripServerOwned = value => {
    if (value && typeof value === 'object') {
      CFG_SERVER_OWNED.forEach(key => { delete value[key]; });
      // Old profiles and Hubs can still contain the retired fullscreen opt-out.
      delete value.petAboveFullscreen;
    }
    return value;
  };
  function safeParseCfg(raw) {
    try { const value = JSON.parse(raw || '{}'); return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
    catch (_) { return {}; }
  }
  const hasSkinChoice = config => 'theme' in config || 'character' in config || '_lastSkinId' in config;
  const skinFields = ['theme', 'character', 'tube', '_lastSkinId', '_defaultLogoVersion'];
  const appearanceFields = [...skinFields, 'petVisible'];
  const personalConfigFields = [...skinFields, 'remind'];
  // Older settings identified the skin only by character and palette. Do not
  // let the current window's ID override that choice when merging a snapshot.
  function mergeCfg(target, incoming) {
    if (!('_lastSkinId' in incoming) && ('character' in incoming || 'theme' in incoming)) {
      delete target._lastSkinId;
    }
    return preserveExplicitLocale(Object.assign(target, incoming));
  }
  function normalizeLocale(value) {
    const locale = String(value || '').trim();
    const registry = global.SoduWorkI18n?.LOCALES;
    return (registry && Object.prototype.hasOwnProperty.call(registry, locale)) || SUPPORTED_LOCALES.has(locale) ? locale : '';
  }
  // A window can save unrelated settings before receiving the language change.
  // Only the picker updates the explicit choice. Full snapshots may lag behind it.
  function preserveExplicitLocale(config) {
    try {
      if (global.localStorage.getItem(LS_CFG_LOCALE_EXPLICIT) === '1') {
        const chosen = normalizeLocale(global.localStorage.getItem(LS_CFG_LOCALE));
        if (chosen) config.locale = chosen;
      }
    } catch (_) { /* Use the snapshot when storage is unavailable. */ }
    return config;
  }
  function localLocaleIntent() {
    try {
      const mirror = normalizeLocale(global.localStorage.getItem(LS_CFG_LOCALE));
      if (!mirror) return '';
      if (global.localStorage.getItem(LS_CFG_LOCALE_EXPLICIT) === '1') return mirror;
      if (global.localStorage.getItem(LS_CFG_LOCALE_SOURCE) === 'hub') return '';
      // Preserve preferences written by versions without the explicit marker,
      // while a fresh profile with only the renderer mirror still accepts Hub.
      const raw = global.localStorage.getItem(LS_CFG);
      const stored = safeParseCfg(raw);
      if (Object.prototype.hasOwnProperty.call(stored, 'locale')) {
        return normalizeLocale(stored.locale) === mirror ? mirror : '';
      }
      // Older clients only persisted the mirror. A non-default mirror is a
      // recoverable local preference, while a fresh profile starts at en-US.
      return mirror === 'en-US' ? '' : mirror;
    } catch (_) { return ''; }
  }
  function cfgSyncPending() {
    try { return global.localStorage.getItem(LS_CFG_PENDING) === '1'; } catch (_) { return true; }
  }
  function pendingConfig(key) {
    try {
      const raw = key && global.localStorage.getItem(LS_CFG_PENDING + '@' + key);
      // Compare drafts and live settings with the same device preference.
      if (raw) return preserveExplicitLocale(stripServerOwned(JSON.parse(raw)));
    } catch (_) {}
    return null;
  }
  function markConfig(key, config) {
    try {
      if (key) global.localStorage.setItem(LS_CFG_PENDING + '@' + key, JSON.stringify(config));
      global.localStorage.setItem(LS_CFG_PENDING + '_scope', key);
      global.localStorage.setItem(LS_CFG_PENDING, '1');
    } catch (_) {}
  }
  function hasPendingConfig(key) {
    try {
      return Boolean(pendingConfig(key)) || (cfgSyncPending() &&
        (!global.localStorage.getItem(LS_CFG_PENDING + '_scope') ||
         global.localStorage.getItem(LS_CFG_PENDING + '_scope') === key));
    } catch (_) { return true; }
  }
  function clearPendingConfig(key) {
    try {
      if (key) global.localStorage.removeItem(LS_CFG_PENDING + '@' + key);
      const owner = global.localStorage.getItem(LS_CFG_PENDING + '_scope');
      if (!owner || owner === key) {
        global.localStorage.removeItem(LS_CFG_PENDING);
        global.localStorage.removeItem(LS_CFG_PENDING + '_scope');
      }
    } catch (_) {}
  }
  const registered = row => Boolean(row && row.ok !== false && !row.activationRequired &&
    (!row.authState || row.authState === 'active') &&
    (row.ok === true || (row.id && row.authState === 'active')));

  function install(store, hooks) {
    const api = () => global.SoduWorkAPI;
    const canPoll = () => !['pending', 'quota'].includes(api()?.clientAuthSnapshot?.().state);
    const emit = (type, detail) => {
      try { global.dispatchEvent(new global.CustomEvent(type, { detail })); } catch (_) {}
    };
    const scope = () => api()?.taskStorageKey?.('ops') || '';
    const current = (epoch, key) => epoch === store._taskEpoch && key === scope();
    // Only this window's explicit choices can require a review. Startup recovery
    // and migration also write complete snapshots, including stale preferences.
    const localEdits = new Map();
    let editScope = '';
    const clone = value => JSON.parse(JSON.stringify(value));
    let configWrite = null;
    Object.defineProperties(store, {
      tasks: { get() { return this._tasks; } }, cfg: { get() { return this._cfg; } },
      taskState: { get() { return this._taskState; } }, taskError: { get() { return this._taskError; } },
    });
    Object.assign(store, {
      _initializing: false, _incomingSeen: Object.create(null),
      _localReady: false, _remoteReady: false, _hasTaskSnapshot: false,
      _taskState: 'loading', _taskError: '', _taskEpoch: 0, _cfgRevision: 0,
      _hydratePromise: null, _configPromise: null, _startupPromise: null,
      _reconnectPromise: null, _heartbeatPromise: null, _waitingHeartbeat: false,
      _snapshotEvents: null, _cfgSyncWarned: false,
      _localLocaleIntent: '',
      _reportTaskSyncError(id, error, message) {
        emit('soduwork-task-sync-error', { id, error });
        if (typeof global.petSay === 'function') global.petSay(message, 6000);
        else try { global.console.error('[task sync]', id, error); } catch (_) {}
      },
      _clearIncomingTasks() { this._incomingSeen = Object.create(null); },
      _emitTaskSource(detail) {
        emit('soduwork-task-source', Object.assign({ state: this._taskState,
          online: this._taskState === 'ready', count: this._tasks.length,
          hub: api()?.hubBase?.() || '' }, detail || {}));
      },
      _setTaskSource(state, error, detail) {
        this._taskState = state; this._taskError = String(error || ''); this._emitTaskSource(detail);
      },
      markTaskOffline(error) {
        if (!this._waitingHeartbeat) {
          this._taskEpoch++; this._hydratePromise = null; this._configPromise = null;
          this._snapshotEvents = null;
        }
        this._waitingHeartbeat = true; this._remoteReady = false;
        this._setTaskSource(this._hasTaskSnapshot ? 'stale' : 'offline', error || '后台服务暂时不可用');
        hooks.render();
      },
      beginEnvironmentSwitch() {
        localEdits.clear();
        clearTimeout(this._syncC); this._syncC = null;
        this._taskEpoch++; this._remoteReady = false; this._hasTaskSnapshot = false;
        this._waitingHeartbeat = false; this._hydratePromise = null; this._configPromise = null;
        this._reconnectPromise = null; this._heartbeatPromise = null; this._snapshotEvents = null; this._startupPromise = null;
        this._tasks.length = 0; this._shadow = Object.create(null); this._clearIncomingTasks();
        this._localLocaleIntent = '';
        if (this._wsOff) { try { this._wsOff(); } catch (_) {} this._wsOff = null; }
        this._setTaskSource('loading', '', { environmentChanged: true });
        emit('soduwork-work-task-change', { type: 'tasks.environment', all: true }); hooks.render();
      },
      refreshTasks(options) {
        if (this._waitingHeartbeat) return options?.reconnect ? this.reconnectTasks() :
          Promise.resolve({ online: false, waitingHeartbeat: true });
        return this.hydrate(true);
      },
      confirmedTask(id) { return this._shadow[id] || null; },
      _writeShadow() {
        try { global.localStorage.setItem(hooks.shadowKey(), JSON.stringify(Object.values(this._shadow))); } catch (_) {}
      },
      _setShadow(rows, persist) {
        this._shadow = Object.create(null);
        (rows || []).forEach(task => { if (task?.id) this._shadow[task.id] = clone(task); });
        if (persist !== false) this._writeShadow();
      },
      _rememberServerTask(task) {
        if (!task?.id) return;
        this._snapshotEvents?.push({ type: 'task.updated', task: clone(task) });
        this._shadow[task.id] = clone(task); this._writeShadow();
      },
      _forgetServerTask(id) {
        this._snapshotEvents?.push({ type: 'task.deleted', id });
        delete this._shadow[id]; this._writeShadow();
      },
      latestPetBehavior() {
        return safeParseCfg(global.localStorage.getItem(LS_CFG)).petBehavior ?? this._cfg.petBehavior;
      },
      saveCfg(...editedFields) {
        if (this._initializing) return;
        const petStyleChanged = editedFields.includes('petStyleId');
        const petBehaviorChanged = editedFields.includes('petBehavior');
        const key = scope(), epoch = this._taskEpoch;
        // Theme and companion edits can race WinSync. Preserve the most
        // recent choice on the other surface when saving this snapshot.
        const stored = safeParseCfg(global.localStorage.getItem(LS_CFG));
        if (petStyleChanged || petBehaviorChanged) {
          for (const field of appearanceFields) {
            if (field in stored && !editedFields.includes(field)) this._cfg[field] = stored[field];
          }
        }
        if (!petStyleChanged && stored.petStyleId) this._cfg.petStyleId = stored.petStyleId;
        if (!petBehaviorChanged && stored.petBehavior) this._cfg.petBehavior = stored.petBehavior;
        preserveExplicitLocale(this._cfg);
        if (editScope !== key) localEdits.clear();
        editScope = key;
        for (const field of editedFields) localEdits.set(field, JSON.stringify(this._cfg[field]));
        this._cfgRevision++; global.localStorage.setItem(LS_CFG, JSON.stringify(this._cfg)); markConfig(key, this._cfg);
        global.WinSync?.pushCfg(editedFields);
        clearTimeout(this._syncC);
        this._syncC = setTimeout(() => { this._syncC = null; if (current(epoch, key)) this._syncCfgToHub(); }, 400);
      },
      _syncCfgToHub({ notifyFailure = true } = {}) {
        if (!api()?.syncConfig) return;
        const epoch = this._taskEpoch, revision = this._cfgRevision, key = scope();
        const pending = pendingConfig(key);
        if (pending && JSON.stringify(pending) !== JSON.stringify(this._cfg)) return;
        // PUT advances the Hub revision. If a second picker edit outlasts
        // the debounce, send only the latest draft after the first response.
        if (configWrite && current(configWrite.epoch, configWrite.key)) {
          if (configWrite.revision !== revision) configWrite.next = { notifyFailure };
          return;
        }
        const request = { epoch, key, revision };
        configWrite = request;
        const finish = () => {
          if (configWrite !== request) return;
          configWrite = null;
          if (request.next && current(epoch, key) && hasPendingConfig(key) && !this._syncC) {
            this._syncCfgToHub(request.next);
          }
        };
        const draftAtStart = JSON.stringify(pending);
        const sameDraft = () => JSON.stringify(pendingConfig(key)) === draftAtStart;
        const done = ok => {
          if (!current(epoch, key) || revision !== this._cfgRevision) return;
          if (ok) {
            if (editScope === key) localEdits.clear();
            if (sameDraft()) clearPendingConfig(key);
            if (this._cfgSyncWarned) { this._cfgSyncWarned = false; global.petSay?.('设置已同步到后台'); }
          }
          else if (notifyFailure && !this._cfgSyncWarned) {
            this._cfgSyncWarned = true;
            global.petSay?.('设置已保存到本机；后台暂不可达，稍后自动重试');
          }
        };
        try {
          Promise.resolve(api().syncConfig(stripServerOwned(Object.assign({}, this._cfg)))).then(value => {
            if (!value?.conflict) return done(value !== false);
            if (!current(epoch, key) || revision !== this._cfgRevision || !sameDraft()) return;
            const edits = value.conflictingKeys.filter(field => editScope === key &&
              localEdits.has(field) && localEdits.get(field) === JSON.stringify(this._cfg[field]));
            this._mergeConfigPatch(value.current);
            value.accept(this._cfg);
            markConfig(key, this._cfg);
            // A device-local preference can survive even a same-field conflict.
            const replaced = edits.filter(field => JSON.stringify(this._cfg[field]) !== localEdits.get(field));
            for (const field of replaced) localEdits.delete(field);
            if (replaced.length) {
              global.petSay?.('设置已在其他窗口更新，请核对后重新保存。');
            }
            request.next = { notifyFailure };
          }, () => done(false)).finally(finish);
        }
        catch (_) { done(false); finish(); }
      },
      _applyConfigPatch(patch) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
        // Reject the entire administrative push from older Hubs. Personal config
        // reads and conflict resolution still merge these preferences normally.
        if (personalConfigFields.some(field => Object.hasOwn(patch, field))) return;
        this._mergeConfigPatch(patch);
        global.petSay?.('管理员更新了设置～');
      },
      _mergeConfigPatch(patch) {
        const previous = { ...this._cfg };
        // An earlier config GET must not overwrite a newer administrator action.
        ++this._cfgRevision;
        const incoming = stripServerOwned({ ...patch });
        // Refresh the local intent because the user may have changed locale
        // after startup while a Hub push was still in flight.
        this._localLocaleIntent = localLocaleIntent();
        if (incoming.locale && this._localLocaleIntent &&
            normalizeLocale(incoming.locale) !== this._localLocaleIntent) delete incoming.locale;
        // WinSync may be queued behind this patch. Merge local appearance
        // edits first so only fields explicitly sent by the Hub override them.
        const latest = safeParseCfg(global.localStorage.getItem(LS_CFG));
        const effects = { ...incoming };
        for (const field of [...appearanceFields, 'petStyleId', 'petBehavior']) {
          if (!(field in latest) || JSON.stringify(latest[field]) === JSON.stringify(previous[field])) continue;
          this._cfg[field] = latest[field];
          if (!(field in incoming)) effects[field] = latest[field];
        }
        // A live theme patch is a change, not an initial settings restore.
        if (!incoming.petStyleId && hasSkinChoice(incoming)) {
          global.rememberPetStyle?.(this._cfg);
        }
        mergeCfg(this._cfg, incoming);
        if (incoming.locale && !this._localLocaleIntent) {
          try { global.localStorage.setItem(LS_CFG_LOCALE_SOURCE, 'hub'); } catch (_) {}
        }
        if (incoming.locale) global.SoduWorkI18n?.setLocale(incoming.locale, { persist: false });
        global.localStorage.setItem(LS_CFG, JSON.stringify(this._cfg)); global.WinSync?.pushCfg();
        hooks.configEffects(effects, previous);
      },
      initLocal() {
        if (!this._localReady) {
          this._tasks.length = 0; this._setShadow([], false);
          this._taskState = 'loading'; this._taskError = ''; this._localReady = true;
        }
        return { tasks: this._tasks, cfg: this._cfg };
      },
      _reconcileLocalLocale() {
        const locale = localLocaleIntent();
        this._localLocaleIntent = locale;
        const stored = safeParseCfg(global.localStorage.getItem(LS_CFG));
        // A recovered mirror also needs syncing when it matches the in-memory
        // default: that default is not evidence of a persisted local choice.
        if (!locale || (normalizeLocale(this._cfg.locale) === locale &&
            normalizeLocale(stored.locale) === locale)) return false;
        ++this._cfgRevision;
        this._cfg.locale = locale;
        try {
          global.localStorage.setItem(LS_CFG, JSON.stringify(stripServerOwned(Object.assign({}, this._cfg))));
          markConfig(scope(), this._cfg);
        } catch (_) {}
        global.SoduWorkI18n?.setLocale(locale, { persist: false, broadcast: false });
        return true;
      },
      _loadConfig(revision) {
        if (this._configPromise || !api()?.getConfig) return;
        const epoch = this._taskEpoch, key = scope();
        if (hasPendingConfig(key)) {
          const draft = pendingConfig(key);
          if (draft) {
            // The shared desktop preferences may have been hydrated by another signed account.
            for (const field of Object.keys(this._cfg)) if (!(field in draft)) delete this._cfg[field];
            mergeCfg(this._cfg, stripServerOwned(draft));
          }
          this._syncCfgToHub({ notifyFailure: global.__deskPanel !== 'preferences' });
          return;
        }
        const startingPet = this._cfg.petStyleId;
        const startingBehavior = JSON.stringify(this._cfg.petBehavior);
        const job = Promise.resolve().then(() => api().getConfig(
          () => current(epoch, key) && this._cfgRevision === revision && !hasPendingConfig(key))).then(apiCfg => {
          if (!current(epoch, key)) return;
          this._localLocaleIntent = localLocaleIntent();
          // A new settings window retries pending device settings even before the user edits anything here.
          if (hasPendingConfig(key)) this._syncCfgToHub({ notifyFailure: global.__deskPanel !== 'preferences' });
          else if (this._cfgRevision === revision && apiCfg && Object.keys(apiCfg).length) {
            const previous = JSON.stringify(this._cfg);
            const incoming = stripServerOwned({ ...apiCfg });
            // A different window may have completed its edit while this GET
            // was in flight. Still restore unrelated settings from the Hub.
            const latest = safeParseCfg(global.localStorage.getItem(LS_CFG));
            if (latest.petStyleId && latest.petStyleId !== startingPet) incoming.petStyleId = latest.petStyleId;
            if (latest.petBehavior && JSON.stringify(latest.petBehavior) !== startingBehavior) {
              incoming.petBehavior = latest.petBehavior;
            }
            // A locale selected on this device is a local preference. Hub may
            // still expose an older per-device default, so keep the local value
            // while accepting unrelated remote configuration fields.
            if (this._localLocaleIntent && incoming.locale &&
              normalizeLocale(incoming.locale) !== this._localLocaleIntent) delete incoming.locale;
            mergeCfg(this._cfg, incoming);
            if (hasSkinChoice(incoming)) global.rememberPetStyle?.(this._cfg);
            if (incoming.locale && !this._localLocaleIntent) {
              try { global.localStorage.setItem(LS_CFG_LOCALE_SOURCE, 'hub'); } catch (_) {}
            }
            if (incoming.locale) global.SoduWorkI18n?.setLocale(incoming.locale, { persist: false });
            global.localStorage.setItem(LS_CFG, JSON.stringify(stripServerOwned(this._cfg)));
            if (previous !== JSON.stringify(this._cfg)) emit('soduwork-config-hydrated', { configChanged: true });
          }
        }).catch(() => { /* Config failure cannot invalidate a successful task snapshot. */ });
        this._configPromise = job;
        job.finally(() => { if (this._configPromise === job) this._configPromise = null; });
      },
      hydrate(force, startedCfgRevision) {
        this.initLocal();
        this._reconcileLocalLocale();
        if (this._waitingHeartbeat) return Promise.resolve({ online: false, waitingHeartbeat: true });
        if (this._hydratePromise) return this._hydratePromise;
        if (this._remoteReady && !force) return Promise.resolve({ online: true, unchanged: true });
        const epoch = this._taskEpoch, key = scope(), events = [];
        this._snapshotEvents = events;
        this._loadConfig(startedCfgRevision == null ? this._cfgRevision : startedCfgRevision);
        const job = (async () => {
          try {
            // Reconciliation must cover writes before this event buffer was opened.
            const snapshot = api().getTasksSnapshot ? await api().getTasksSnapshot({ fresh: true }) :
              { items: await api().getTasks(), online: api().online === true };
            if (!current(epoch, key) || snapshot?.stale) return { online: false, stale: true };
            if (snapshot?.online !== true || !Array.isArray(snapshot.items)) {
              this.markTaskOffline(snapshot?.error); return { online: false };
            }
            // Events/confirmed writes arriving after the GET began outrank its older snapshot.
            const rows = global.TaskSync.applySnapshotEvents(snapshot.items, events);
            api().adoptVerifiedTaskOperations?.(rows); this._setShadow(rows);
            const ids = new Set(rows.map(task => task.id)), readOnly = new Set(rows.filter(task => task.readOnly).map(task => task.id));
            const ops = this._readTaskOps().filter(op => (op.kind === 'put' || ids.has(op.id)) && !readOnly.has(op.id));
            this._writeTaskOps(ops);
            // An explicit undo can outlive the old DELETE echo. Preserve only
            // those already-visible restorations, never an unconfirmed create.
            const restores = new Set(ops.filter(op => op.kind === 'put' && op.restore &&
              this._tasks.some(task => task.id === op.id)).map(op => op.id));
            const base = rows.concat(this._tasks.filter(task => restores.has(task.id) && !ids.has(task.id)));
            const visible = global.TaskSync.applyOperations(base, ops.filter(op =>
              (op.kind !== 'put' || restores.has(op.id)) && !op.blocked));
            const changed = global.TaskSync.reconcileSnapshot(this._tasks, visible);
            if (changed) this._mirrorTasks(false);
            this._hasTaskSnapshot = true; this._remoteReady = true;
            this._setTaskSource('ready', '', { tasksChanged: changed }); this._scheduleTaskFlush(0);
            return { online: true, tasksChanged: changed };
          } catch (error) {
            if (!current(epoch, key)) return { online: false, stale: true };
            this.markTaskOffline(String(error?.message || error)); return { online: false, error: this._taskError };
          }
        })();
        this._hydratePromise = job;
        job.finally(() => {
          if (this._hydratePromise === job) this._hydratePromise = null;
          if (this._snapshotEvents === events) this._snapshotEvents = null;
        });
        return job;
      },
      async init() { this.initLocal(); return this.hydrate(); },
      reconnectTasks(registration) {
        if (this._reconnectPromise) return this._reconnectPromise;
        const epoch = this._taskEpoch, key = scope(), wasOnline = api()?.online === true;
        const job = (async () => {
          try {
            const row = registration || await api().registerClient();
            if (!current(epoch, key)) return { online: false, stale: true };
            // Registration may be a cached Electron session. Require a real authenticated HTTP heartbeat.
            const reachable = registered(row) && await api().checkConnection?.();
            if (!current(epoch, key)) return { online: false, stale: true };
            if (!reachable) { this.markTaskOffline(row?.error); return { online: false }; }
            this._waitingHeartbeat = false;
            const result = await this.hydrate(true);
            if (result.online) { connectRealtime(); emit('soduwork-store-hydrated', result); global.MateNoticeSync?.tick(true); if (!wasOnline) hooks.recovered?.(); }
            return result;
          } catch (error) {
            if (current(epoch, key)) this.markTaskOffline(String(error?.message || error));
            return { online: false };
          }
        })();
        this._reconnectPromise = job;
        job.finally(() => { if (this._reconnectPromise === job) this._reconnectPromise = null; });
        return job;
      },
      heartbeat() {
        if (!canPoll()) return Promise.resolve({ online: false, authenticationRequired: true });
        if (this._heartbeatPromise) return this._heartbeatPromise;
        const epoch = this._taskEpoch, key = scope();
        const job = (async () => {
          if (this._waitingHeartbeat || api().online === false) return this.reconnectTasks();
          let row;
          try { row = await api().registerClient(); } catch (_) {}
          if (!current(epoch, key)) return { online: false, stale: true };
          if (!registered(row)) {
            if (api().online === false || row?.ok === false) this.markTaskOffline(row?.error);
            return { online: false };
          }
          global.MateNoticeSync?.tick();
          if (!this._remoteReady) return this.reconnectTasks(row);
          return { online: true, unchanged: true };
        })();
        this._heartbeatPromise = job;
        job.finally(() => { if (this._heartbeatPromise === job) this._heartbeatPromise = null; });
        return job;
      },
    });

    function connectRealtime() {
      if (!canPoll() || !api()?.connectWS || store._wsOff) return;
      store._wsOff = api().connectWS(event => store.applyServerEvent(event));
    }
    async function startup() {
      const revision = store._cfgRevision, epoch = store._taskEpoch;
      try { await api().registerClient(); } catch (_) {}
      if (epoch !== store._taskEpoch) return { online: false, stale: true };
      if (!canPoll()) return { online: false, authenticationRequired: true };
      const result = await store.hydrate(false, revision);
      if (result.stale) return result;
      hooks.syncBindings();
      if (result.online) emit('soduwork-store-hydrated', result);
      connectRealtime(); global.MateNoticeSync?.tick(true);
      return result;
    }
    global.addEventListener?.('soduwork-data-scope-changed', () => { store.beginEnvironmentSwitch(); hooks.scopeChanged(); });
    function syncAuthLifecycle() {
      if (!canPoll()) {
        clearInterval(store._hbTimer); store._hbTimer = null;
        if (store._wsOff) { store._wsOff(); store._wsOff = null; }
        store._startupPromise = null;
        return;
      }
      if (store._localReady) {
        if (!store._hbTimer) store._hbTimer = setInterval(() => { void store.heartbeat(); }, 20000);
        // Enrollment itself publishes auth state. Defer startup so its original
        // caller can install the single-flight promise before this listener runs.
        Promise.resolve().then(() => { if (!store._startupPromise && canPoll()) store._startupPromise = startup(); });
      }
    }
    global.addEventListener?.('soduwork-device-auth', syncAuthLifecycle);
    global.addEventListener?.('soduwork-client-auth-required', syncAuthLifecycle);
    global.addEventListener?.('soduwork-ws-open', () => {
      store.scheduleRecommendationRefresh?.();
      if (store._remoteReady && !store._waitingHeartbeat) void store.refreshTasks();
      global.MateNoticeSync?.tick(true);
    });
    global.addEventListener?.('soduwork-domain-changed', event => {
      if (event.detail?.domain === 'config') store._loadConfig(store._cfgRevision);
    });
    global.initData = async function initData() {
      store.initLocal(); hooks.syncBindings();
      if (!api()) return;
      if (!canPoll()) return;
      if (!store._hbTimer) store._hbTimer = setInterval(() => { void store.heartbeat(); }, 20000);
      if (!store._startupPromise) store._startupPromise = startup();
    };
  }
  global.SoduWorkStoreLifecycle = { install, safeParseCfg, stripServerOwned, mergeCfg };
})(window);
