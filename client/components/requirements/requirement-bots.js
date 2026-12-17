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
      if (t.hasExecutionHistory || t.requirementEditBlocked || t.maintenanceBlocked) return false;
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
    // Older recovery jobs either predated the retry counter or retained a
    // preflight deadline after exhaustion. New terminal receipts have neither
    // shape. Recheck the idle projection again immediately before dispatch.
    return old.recheckIdleClaim === true && old.manual === false && sameOptions(old, config) &&
      (old.retries === undefined || old.retries === 2 && Number.isFinite(old.retryAt));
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
  // Only the Hub can confirm that no workflow was started. Never trust
  // retry hints from an agent, a failed POST or a local execution session.
  const transient = new Map([
    ['DEVICE_STARTING','执行机正在扫描底座'], ['DEVICE_UNAVAILABLE','执行机暂不可用'],
    ['ISSUE_UNAVAILABLE','暂时无法查询来源 Issue'], ['BRANCH_UNAVAILABLE','暂时无法读取远端分支'],
  ]);
  const preflightReasons = new Map([...transient,
    ['DETAIL_UNAVAILABLE','暂时无法读取需求详情'],
    ['ISSUE_FORBIDDEN','无权读取来源 Issue'], ['ISSUE_NOT_FOUND','找不到来源 Issue'],
    ['BRANCH_FORBIDDEN','请检查仓库访问权限'], ['BRANCH_INVALID','请检查仓库地址和目标分支'],
    ['ISSUE_INVALID','请检查 Issue 来源和仓库配置'], ['ISSUE_CLOSED','来源 Issue 已关闭'],
    ['CLAIM_FORBIDDEN','当前设备无执行权限'], ['AGENT_UNAVAILABLE','请检查底座安装和登录状态'],
    ['WORKFLOW_UNAVAILABLE','请检查项目交付流程'], ['PREFLIGHT_FAILED','项目流程预检未通过'],
    ['NOT_READY','请核对需求状态和执行设置'], ['BUSY','需求正在派发'],
  ]);
  function delayedClaims(state) {
    if (!state.execute.enabled || !ready()) return [];
    const currentTasks = new Map(tasksNow().map(t => [t.id,t]));
    return state.jobs.filter(item => {
      const t = currentTasks.get(item.id);
      return item.mode === 'execute' && !item.manual && item.status === 'waiting' && item.retryAt > Date.now() &&
        (transient.has(item.preflightCode) || item.preflightCode === 'DETAIL_UNAVAILABLE') && sameOptions(state.execute, item) &&
        eligible('execute', t, false, item.agentId) && idleClaim(t) && keyFor('execute', t) === item.key;
    });
  }
  function retryIdle() {
    const scope = storage(), state = read(scope), jobs = delayedClaims(state);
    if (!jobs.length) return 0;
    for (const item of jobs) delete item.retryAt;
    if (!save(state, scope)) return 0;
    schedule();
    return jobs.length;
  }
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
      if (!item.manual && temporaryReadError(error)) {
        // No dispatch was attempted. Only extend the read budget when the
        // board still confirms this exact claim has no execution history.
        const task = item.mode === 'execute' && tasksNow().find(t => t.id === item.id);
        if (task && eligible('execute', task, false, adapterId) && idleClaim(task) && item.key === keyFor('execute', task))
          return {ok:false, retry:retryPreflight, code:'DETAIL_UNAVAILABLE', reason:retryRead.reason};
        return retryRead;
      }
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
      if (result?.state === 'started') return {ok:true};
      const code = result?.preflightCode;
      if (requireClaim && result?.state === 'pending' &&
          ['DEVICE_UNAVAILABLE', 'SOURCE_UNAVAILABLE'].includes(result.reason)) {
        if (code === undefined && result.retryable === undefined) return retryPreflight;
        if (result.retryable === true && transient.has(code) && idleClaim(task))
          return {ok:false, retry:retryPreflight, code};
      }
      return {ok:false, code, reason:result?.detail || preflightReasons.get(code) || '尚未启动项目流程'};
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
    const waiting = j => j.status === 'waiting' && !(j.retryAt > Date.now());
    const item = state.jobs.find(j => waiting(j) && !j.retries) || state.jobs.find(waiting);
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
      const preflight = result?.retry === retryPreflight;
      const retry = config.enabled && sameOptions(config, item) &&
        (preflight || (result === retryRead || result === retryPreflight) && (latest.retries || 0) < 2);
      latest.status = retry ? 'waiting' : result?.ok ? 'started' : 'blocked';
      delete latest.retryAt;
      delete latest.preflightCode;
      if (item.mode === 'execute' && preflightReasons.has(result?.code)) latest.preflightCode = result.code;
      if (retry) {
        latest.retries = (latest.retries || 0) + 1;
        // A busy Runner or a temporary outage can last longer than two scans.
        // Back off to one probe every 15 minutes until the selected device recovers.
        latest.retryAt = Date.now() + refreshMs * Math.min(15, 2 ** Math.max(0, latest.retries - 2));
        if (preflight) latest.recheckIdleClaim = true;
      }
      // Persist only allowlisted codes, never provider text or project details.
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
    reason: (key, item) => reasons.get(key) ||
      preflightReasons.get((item || read().jobs.find(j => j.key === key))?.preflightCode),
    delayedClaims, retryIdle, claimed, schedule, previousReview };
})(window);
