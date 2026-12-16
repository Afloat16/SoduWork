/* Per-account, per-device opt-in. Only Hub-confirmed claims can start work
 * automatically. A task.created notification or an assignment is not a claim. */
(function (global) {
  'use strict';
  const refreshMs = 60000;
  const api = () => global.SoduWorkAPI;
  const storage = () => {
    const key = api()?.taskStorageKey?.('ops');
    return key && !key.endsWith('@unbound') ? key + ':requirement-bots-v1' : '';
  };
  const tasksNow = () => typeof tasks === 'undefined' ? [] : tasks.filter(global.Requirements.isRequirement);
  const authorized = auth => typeof Store !== 'undefined' && !!storage() && !!auth?.user?.id &&
    auth.clientId === api()?.clientId && !!auth.clientId && auth.requestsAllowed === true;
  const ready = () => {
    const auth = api()?.clientAuthSnapshot?.();
    return authorized(auth) && Store.taskState === 'ready' && auth.online === true;
  };
  let epoch = 0, timer, running = false, again = false;
  const project = t => String(t.projectId || '');
  const source = t => !!(t.repositoryIssue || t.extRepo || t.requirementContent?.sourceIssue ||
    /^(github|gitlab)_issue$/.test(t.origin));
  const route = t => t.repoId ? 'issue' : source(t) || !t.assigneeUserId || t.kind === 'bug' ? 'artifact' : 'local';
  const review = () => global.RequirementBotReview;
  const execute = () => global.RequirementBotExecute;
  const validAgent = id => typeof id === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(id) && id !== 'freehand';
  function available(id, health, accessMode = 'full') {
    const access = health?.accessControl;
    return validAgent(id) && health?.ok === true && !['unknown', 'unauthed'].includes(health.authStatus) &&
      !['unknown', 'unauthed'].includes(health.state) && access?.supported === true &&
      ['standard','full'].includes(accessMode) && Array.isArray(access.modes) &&
      access.modes.includes('standard') && access.modes.includes(accessMode);
  }
  async function plugins() {
    const model = global.ChatPluginMentionModel;
    if (!model || !api()?.pluginCatalog) throw Error('对话插件暂不可用');
    const reply = await api().pluginCatalog();
    if (!Array.isArray(reply?.items)) throw Error('插件目录加载失败');
    return model.normalizeCatalog(reply).filter(item =>
      item.installed && item.enabled && item.conversationUse.available && !item.conversationUse.requiresProject &&
      item.entrypoints.conversation !== false && item.kind !== 'workflow' && item.template !== 'workflow' &&
      !item.inputs.some(field => field.required)).map(item => ({id:item.pluginId, name:item.name}));
  }
  async function selectedPlugins(pluginId) {
    if (!pluginId) return [];
    if (!(await plugins()).some(item => item.id === pluginId)) throw Error('所选插件不可用，请重新选择');
    return [{pluginId}];
  }
  const keyFor = (mode, t) => JSON.stringify([mode, t.id, project(t), mode === 'review'
    ? review().key(t) : [t.requirementVersion, t.repoId || '', t.repositoryIssue?.catalogId || '', route(t)]]);
  function eligible(mode, t, manual, adapterId, legacyClaim = false) {
    if (!t?.id || t.archivedAt || !global.Requirements.isRequirement(t)) return false;
    if (mode === 'review') return !!(review()?.eligible(t) && review().key(t));
    if (!manual) {
      const claimed = t.claimedByMe === true || legacyClaim === true && t.claimedByMe === undefined;
      if (!claimed || !t.assigneeUserId || t.assigneeUserId !== api()?.clientAuthSnapshot?.()?.user?.id) return false;
    }
    if (t.status !== 'todo' || global.Requirements.stage(t) !== 'ready' || t.canClaim ||
        !Number.isSafeInteger(t.requirementVersion) || t.requirementVersion < 1 ||
        t.ownerClientId !== api()?.clientId || !t.ownerClientId || t.canViewExecution === false) return false;
    if (t.repoId) {
      const uid = api()?.clientAuthSnapshot?.()?.user?.id;
      return Boolean(uid && t.assigneeUserId === uid && t.projectId && t.repositoryIssue?.catalogId &&
        !t.repositoryIssue.startedAt && !t.workRouting?.issueDelivery?.runId && !t.workflow?.id);
    }
    const artifactOnly = route(t) === 'artifact';
    return (!artifactOnly || manual) && !!execute()?.eligible(t, {artifactOnly, adapterId});
  }
  const validPlugin = id => typeof id === 'string' && id === id.trim() && id.length <= 320 && !/[\x00-\x1f\x7f]/.test(id);
  const setting = value => ({
    enabled: value?.enabled === true && validAgent(value.agentId) &&
      (value.accessMode === undefined || ['standard','full'].includes(value.accessMode)) &&
      (value.pluginId === undefined || validPlugin(value.pluginId)),
    agentId: validAgent(value?.agentId) ? value.agentId : 'pi',
    accessMode: value?.accessMode === undefined || value.accessMode === 'full' ? 'full' : 'standard',
    pluginId: validPlugin(value?.pluginId) ? value.pluginId : '',
  });
  const sameOptions = (a, b) => a.agentId === b.agentId && a.accessMode === b.accessMode && a.pluginId === b.pluginId;
  function read(scope = storage()) {
    let data;
    try {
      data = scope && JSON.parse(global.localStorage.getItem(scope));
    } catch (_) {}
    const execute = setting(data?.execute), review = setting(data?.review);
    // Prior opt-ins covered one project. Keep deduplication receipts, never
    // turn that narrower consent into a device-wide opt-in or replay old jobs.
    const jobs = Array.isArray(data?.jobs) ? data.jobs.filter(j => {
      if (!['execute', 'review'].includes(j?.mode)) return false;
      if (j.status !== 'waiting') return true;
      const config = j.mode === 'execute' ? execute : review;
      // Never elevate pending work authorized under the old standard-only policy.
      if (j.accessMode === undefined) { j.accessMode = 'standard'; j.pluginId = ''; }
      return validAgent(j.agentId) && ['standard','full'].includes(j.accessMode) && validPlugin(j.pluginId) &&
        (j.manual === true || config.enabled && sameOptions(config, j));
    }) : [];
    return {execute, review, jobs};
  }
  function save(data, scope) {
    if (!scope || storage() !== scope) return false;
    try { global.localStorage.setItem(scope, JSON.stringify(data)); }
    catch (_) { global.petSay?.('无法保存机器人设置，已暂停本次操作'); return false; }
    global.RequirementBotPanel?.sync();
    return true;
  }
  function configure(mode, options = {}) {
    const scope = storage(), state = read(scope);
    if (!scope || !['execute','review'].includes(mode)) return false;
    const {enabled, agentId, accessMode, pluginId} = {...state[mode], ...options};
    if (typeof enabled !== 'boolean' || !validAgent(agentId) || !['standard','full'].includes(accessMode) ||
        !validPlugin(pluginId)) return false;
    if (enabled && !ready()) return false;
    const next = {enabled, agentId, accessMode, pluginId};
    if (state[mode].enabled === enabled && sameOptions(state[mode], next)) return true;
    state[mode] = next;
    state.jobs = state.jobs.filter(j => j.mode !== mode || j.manual || j.status !== 'waiting');
    if (!save(state, scope)) return false;
    schedule();
    return true;
  }
  function job(mode, task, manual, {agentId, accessMode, pluginId}) {
    return {key:keyFor(mode, task), mode, id:task.id, agentId, accessMode, pluginId,
      version:task.requirementVersion, status:'waiting', manual, at:Date.now(), retries:0};
  }
  // Older project-scoped jobs had no selected runtime. A blocked receipt can be
  // superseded only by a new opt-in and a Hub-confirmed, never-started Issue.
  function idleClaim(task) {
    return task.claimedByMe === true && task.hasExecutionHistory === false &&
      !task.requirementEditBlocked && !task.maintenanceBlocked && route(task) === 'issue';
  }
  function recoverIdleClaim(old, task, config) {
    if (old.status !== 'blocked' || old.id !== task.id || old.version !== task.requirementVersion ||
        !idleClaim(task)) return false;
    if (!('agentId' in old)) return old.project === project(task);
    // The first upgrade could check a claim before the Runner finished its
    // initial scan. Only those recovery jobs lacked an initial retry counter.
    // New receipts persist it before dispatch, so a failure cannot loop.
    return old.recheckIdleClaim === true && old.manual === false && old.retries === undefined &&
      sameOptions(old, config);
  }
  function enqueue(task, manual = false, mode = 'execute') {
    return addJob(task, manual, mode, false);
  }
  // Previous clients acknowledged the send even when the later access check
  // rejected the report. Allow an explicit retry, never an automatic replay.
  const previousReview = item => item?.mode === 'review' && item.status === 'started' && item.accessMode === undefined;
  function addJob(task, manual, mode, legacyClaim) {
    const scope = storage(), state = read(scope);
    const config = state[mode];
    if (!scope || !ready() || (!manual && !config.enabled) ||
        !eligible(mode, task, manual, config.agentId, legacyClaim)) return false;
    const next = job(mode, task, manual, config);
    if (legacyClaim) next.legacyClaim = true;
    const old = state.jobs.find(j => j.key === next.key);
    if (old && !(manual && (['blocked','canceled'].includes(old.status) || previousReview(old)))) return false;
    if (old) state.jobs.splice(state.jobs.indexOf(old), 1);
    state.jobs.push(next);
    if (!save(state, scope)) return false;
    schedule();
    return true;
  }
  async function claimed(task) {
    // A team-inbox response has no role projection. Fetch it from Hub, never
    // infer the right to run from a local notification or a stale cache.
    const scope = storage(), generation = epoch;
    const config = read(scope).execute;
    if (!scope || !config.enabled || task.ownerClientId !== api()?.clientId) return;
    try {
      const fresh = await api().getTask(task.id);
      if (scope !== storage() || generation !== epoch || !sameOptions(config, read(scope).execute) || fresh.id !== task.id ||
          project(task) !== project(fresh) || task.requirementVersion !== fresh.requirementVersion ||
          (task.repoId || '') !== (fresh.repoId || '')) return;
      // Only the direct response to a successful claim supports older Hub
      // versions which did not project the claim flag on either response.
      addJob(fresh, false, 'execute', task.claimedByMe === undefined && fresh.claimedByMe === undefined);
    } catch (_) {
      if (scope === storage() && generation === epoch) global.petSay?.('已认领，未能核对执行条件，请在需求池中查看');
    }
  }
  function cancel(key) {
    const scope = storage(), state = read(scope);
    const item = state.jobs.find(j => j.key === key);
    if (item?.status !== 'waiting') return false;
    item.status = 'canceled';
    return save(state, scope);
  }
  function schedule() {
    if (running) { again = true; return; }
    if (timer) return;
    timer = global.setTimeout(() => { timer = null; void pump(); }, 200);
  }
  function current(scope, generation, item) {
    if (epoch !== generation || !ready() || scope !== storage()) return false;
    const state = read(scope);
    const config = state[item.mode];
    return (item.manual || config.enabled) && sameOptions(config, item) &&
      state.jobs.some(j => j.key === item.key && j.status === 'starting' && j.at === item.at);
  }
  const retryRead = {ok:false, reason:'未能核对需求，请检查连接'};
  const retryPreflight = {ok:false, reason:'执行机或仓库暂未就绪，请检查后重试'};
  function temporaryReadError(error) {
    if (error?.retryable === false) return false;
    if (error?.status) return [408,429,500,502,503,504].includes(error.status);
    return ['AbortError','TimeoutError','TypeError'].includes(error?.name) ||
      ['ETIMEDOUT','ECONNRESET'].includes(error?.code);
  }
  async function launch(item, isCurrent) {
    const adapterId = item.agentId;
    // A long queue can outlive a one-off confirmation. Automatic jobs have
    // ongoing consent only if the current projection still matches the job.
    if (Date.now() - item.at > 15 * 60 * 1000 && (item.manual || !tasksNow().some(t =>
      t.id === item.id && eligible(item.mode, t, false, adapterId) && item.key === keyFor(item.mode, t))))
      return {ok:false, reason:'排队已超时，请重新确认'};
    let task;
    try { task = await api().getTask(item.id); }
    catch (error) {
      // A failed GET cannot have started work. Never retry ambiguous sends.
      if (!item.manual && temporaryReadError(error)) return retryRead;
      return {ok:false, reason:'未能核对需求，请检查连接或权限'};
    }
    if (!isCurrent() || !eligible(item.mode, task, item.manual, adapterId, item.legacyClaim) ||
        (item.recheckIdleClaim && !idleClaim(task)) || item.key !== keyFor(item.mode, task) ||
        item.version !== task.requirementVersion)
      return {ok:false, reason:'需求或权限已变更，请重新确认'};
    const options = {isCurrent, adapterId, accessMode:item.accessMode, pluginId:item.pluginId};
    if (item.mode === 'review') return review().run(task, options);
    if (route(task) === 'issue') {
      const health = await global.soduWorkAPI?.conversationSession?.probe(adapterId);
      if (!available(adapterId, health, item.accessMode)) return {ok:false, reason:'执行底座不可用，请重新选择'};
      if (!isCurrent()) return {ok:false, reason:'接单设置已变化'};
      const requireClaim = !item.manual && task.claimedByMe === true;
      // The project workflow owns permissions on unclaimed manual assignments.
      const result = await api().dispatchClaimedIssue(task, adapterId, {requireClaim,
        ...(task.claimedByMe === true ? {accessMode:item.accessMode} : {})});
      // These two Hub receipts are returned before a workflow can be created.
      if (requireClaim && result?.state === 'pending' &&
          ['DEVICE_UNAVAILABLE', 'SOURCE_UNAVAILABLE'].includes(result.reason)) return retryPreflight;
      return {ok:result?.state === 'started', reason:result?.detail || '尚未启动项目流程'};
    }
    return execute().run(task, {...options, artifactOnly:route(task) === 'artifact'});
  }
  async function step(scope, generation) {
    if (!ready() || !scope || generation !== epoch || storage() !== scope) return;
    let state = read(scope);
    if (state.jobs.length > 100) {
      const live = new Set(tasksNow().filter(t => ['ready','reviewing'].includes(global.Requirements.stage(t))).map(t => t.id));
      state.jobs = state.jobs.filter(j => j.status === 'waiting' || live.has(j.id) || Date.now() - j.at < 30 * 86400000);
    }
    if (state.execute.enabled || state.review.enabled) {
      const existing = new Map(state.jobs.map(j => [j.key, j]));
      for (const t of tasksNow()) {
        const mode = global.Requirements.stage(t) === 'reviewing' ? 'review' : 'execute';
        const config = state[mode];
        if (!config.enabled || !eligible(mode, t, false, config.agentId)) continue;
        const next = job(mode, t, false, config);
        const old = existing.get(next.key);
        if (old) {
          if (mode !== 'execute' || !recoverIdleClaim(old, t, config)) continue;
          next.recheckIdleClaim = true;
          state.jobs.splice(state.jobs.indexOf(old), 1);
        }
        state.jobs.push(next);
        existing.set(next.key, next);
      }
    }
    const item = state.jobs.find(j => j.status === 'waiting' && !(j.retryAt > Date.now()));
    if (!item) return;
    // Persist before any native call. An interrupted/ambiguous start is never replayed.
    item.status = 'starting';
    if (!save(state, scope)) return;
    let result;
    try { result = await launch(item, () => current(scope, generation, item)); }
    catch (_) { result = {ok:false, reason:'未确认启动结果，请先查看需求记录'}; }
    if (generation !== epoch || storage() !== scope) return;
    state = read(scope);
    const latest = state.jobs.find(j => j.key === item.key && j.at === item.at);
    if (latest) {
      const config = state[item.mode];
      const retry = (result === retryRead || result === retryPreflight) && (latest.retries || 0) < 2 &&
        config.enabled && sameOptions(config, item);
      latest.status = retry ? 'waiting' : result?.ok ? 'started' : 'blocked';
      if (retry) {
        latest.retries = (latest.retries || 0) + 1;
        latest.retryAt = Date.now() + refreshMs;
      }
      // Persist only the decision, keep error messages in this window.
      if (!result?.ok && !retry) {
        const reason = String(result?.reason || '请查看需求详情').slice(0, 130);
        reasons.set(item.key, reason);
        global.petSay?.(reason);
      } else reasons.delete(item.key);
      save(state, scope);
    }
    again = true;
    if (result?.ok) await Store.refreshTasks?.({ reconnect: true });
  }
  const reasons = new Map();
  async function pump() {
    if (running) { again = true; return; }
    const scope = storage(), generation = epoch, state = read(scope);
    if (!state.execute.enabled && !state.review.enabled && !state.jobs.some(j => j.status === 'waiting')) return;
    running = true; again = false;
    try {
      if (global.navigator?.locks) await global.navigator.locks.request('requirement-bots:' + scope, () => step(scope, generation));
      else await step(scope, generation);
    } catch (_) { global.petSay?.('机器人已暂停，请检查需求状态'); }
    finally { running = false; if (again) schedule(); }
  }
  // Store's normal heartbeat checks connectivity, but a missed WebSocket
  // update on a healthy connection needs a fresh task snapshot.
  async function wake() {
    if (running || !authorized(api()?.clientAuthSnapshot?.()) || Store.taskState === 'loading') return;
    const scope = storage(), generation = epoch, state = read(scope);
    if (!state.execute.enabled && !state.review.enabled) return;
    try {
      const snapshot = await Store.refreshTasks?.({ reconnect:true });
      if (snapshot?.online === false || generation !== epoch || scope !== storage()) return;
      schedule();
    } catch (_) { /* Store reconnects independently. Try again on the next tick. */ }
  }
  global.setInterval?.(wake, refreshMs);
  global.addEventListener('online', wake);
  for (const name of ['DOMContentLoaded','soduwork-work-task-change','soduwork-task-source','soduwork-approvals-changed','focus']) {
    global.addEventListener(name, schedule);
  }
  global.addEventListener('soduwork-data-scope-changed', () => {
    epoch++; reasons.clear(); global.RequirementBotPanel?.close(); schedule();
  });
  global.addEventListener('storage', event => {
    if (event.key === storage()) { global.RequirementBotPanel?.sync(); schedule(); }
  });
  global.RequirementBots = { read, configure, validAgent, available, plugins, selectedPlugins, eligible, enqueue, cancel, keyFor, route, ready, tasksNow,
    reason: key => reasons.get(key), claimed, schedule, previousReview };
})(window);
