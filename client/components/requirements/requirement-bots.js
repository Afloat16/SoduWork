/* Per-account, per-device opt-in. Only Hub-confirmed claims can start work
 * automatically. Project pickup converts eligible work into a Hub claim. */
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
  function keyFor(mode, t) {
    const correction = t.workRouting?.reworkPending;
    const target = mode === 'review' ? review().key(t) : correction?.requestId ?
      [t.requirementVersion, 'rework', correction.requestId, correction.versionId] :
      [t.requirementVersion, t.repoId || '', t.repositoryIssue?.catalogId || '', route(t)];
    return JSON.stringify([mode, t.id, project(t), target]);
  }
  // A reviewer cannot grant access to an executor's machine. Require both
  // the original local opt-in receipt and today's unchanged project grant.
  function canRework(state, task, requestId) {
    const {plan, execute:config} = state;
    const auth = api().clientAuthSnapshot();
    return plan?.rework === true && plan.projectId === task.projectId && route(task) === 'local' &&
      task.ownerClientId === auth.clientId && task.assigneeUserId === auth.user?.id &&
      execute().eligible(task, {adapterId:config.agentId, reworkRequestId:requestId}) &&
      state.jobs.some(first => first.id === task.id && first.mode === 'execute' && first.allowRework === true &&
        first.status === 'started' && first.projectId === plan.projectId && first.version === task.requirementVersion &&
        sameOptions(first, config) && first.conversationId && first.conversationId === task.workRouting.conversationTurn?.conversationId);
  }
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
  const validPlan = plan => typeof plan?.projectId === 'string' && !!plan.projectId &&
    plan.projectId.length <= 36 && plan.projectId.trim() === plan.projectId && typeof plan.includePool === 'boolean' &&
    (plan.rework === undefined || typeof plan.rework === 'boolean');
  const inScope = (state, task) => !state.plan || state.plan.projectId === project(task);
  let nextPickup = 0, pickupStatus = '', pickupState = 'running', planRevision = 0;
  function read(scope = storage()) {
    let data;
    try {
      data = scope && JSON.parse(global.localStorage.getItem(scope));
    } catch (_) {}
    const stageSetting = value => setting(value?.enabled === 'project'
      ? {...value, enabled: validPlan(data?.plan)} : value);
    const execute = stageSetting(data?.execute), review = stageSetting(data?.review);
    const plan = validPlan(data?.plan) && execute.enabled && review.enabled ? data.plan : null;
    // A damaged project opt-in must never become an account-wide opt-in.
    if (data?.plan != null && !plan) execute.enabled = review.enabled = false;
    // Prior opt-ins covered one project. Keep deduplication receipts, never
    // turn that narrower consent into a device-wide opt-in or replay old jobs.
    const jobs = Array.isArray(data?.jobs) ? data.jobs.filter(j => {
      if (!['execute', 'review'].includes(j?.mode)) return false;
      if (j.status !== 'waiting') return true;
      const config = j.mode === 'execute' ? execute : review;
      // Never elevate pending work authorized under the old standard-only policy.
      if (j.accessMode === undefined) { j.accessMode = 'standard'; j.pluginId = ''; }
      return validAgent(j.agentId) && ['standard','full'].includes(j.accessMode) && validPlugin(j.pluginId) &&
        (j.manual === true || config.enabled && sameOptions(config, j) &&
          (!plan || j.projectId === plan.projectId));
    }) : [];
    return {execute, review, jobs, plan};
  }
  function save(data, scope) {
    if (!scope || storage() !== scope) return false;
    // Older desktops only understand enabled === true (account wide).
    // A project grant must remain off when that client reads this key.
    const stored = data.plan ? {...data, execute:{...data.execute, enabled:'project'},
      review:{...data.review, enabled:'project'}} : data;
    try { global.localStorage.setItem(scope, JSON.stringify(stored)); }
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
    if ((enabled && !ready()) || (state.plan && !enabled)) return false;
    const next = {enabled, agentId, accessMode, pluginId};
    if (state[mode].enabled === enabled && sameOptions(state[mode], next)) return true;
    state[mode] = next;
    state.jobs = state.jobs.filter(j => j.mode !== mode || j.manual || j.status !== 'waiting');
    if (!save(state, scope)) return false;
    nextPickup = 0; pickupStatus = ''; pickupState = 'running';
    schedule();
    return true;
  }
  function configurePlan(plan) {
    const scope = storage(), state = read(scope);
    if (!scope || (plan !== null && (!validPlan(plan) || !ready()))) return false;
    if (!plan && !state.plan) return true;
    state.plan = plan && {projectId:plan.projectId, includePool:plan.includePool, ...(plan.rework ? {rework:true} : {})};
    // Do not carry project-scoped consent back to all projects.
    state.execute.enabled = state.review.enabled = !!plan;
    state.jobs = state.jobs.filter(j => j.manual || j.status !== 'waiting');
    if (!save(state, scope)) return false;
    planRevision++; nextPickup = 0; pickupStatus = ''; pickupState = 'running';
    global.RequirementBotPanel?.sync();
    schedule();
    return true;
  }
  function job(mode, task, manual, {agentId, accessMode, pluginId}, plan) {
    const revise = !manual && mode === 'execute' && plan?.rework && route(task) === 'local';
    const requestId = task.workRouting?.reworkPending?.requestId;
    return {key:keyFor(mode, task), mode, id:task.id, agentId, accessMode, pluginId,
      ...(revise ? requestId ? {reworkRequestId:requestId} : {allowRework:true} : {}),
      projectId:project(task), version:task.requirementVersion, status:'waiting', manual, at:Date.now(), retries:0};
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
    if (!scope || !ready() || (!manual && (!config.enabled || !inScope(state, task))) ||
        !eligible(mode, task, manual, config.agentId, legacyClaim)) return false;
    const next = job(mode, task, manual, config, state.plan);
    if (legacyClaim) next.legacyClaim = true;
    const old = state.jobs.find(j => j.key === next.key);
    if (old && !(manual && (['blocked','canceled'].includes(old.status) || previousReview(old)))) return false;
    if (mode === 'review' && old?.reviewAttempt) next.reviewAttempt = old.reviewAttempt;
    if (old) state.jobs.splice(state.jobs.indexOf(old), 1);
    state.jobs.push(next);
    if (!save(state, scope)) return false;
    schedule();
    return true;
  }
  async function claimed(task) {
    // A team-inbox response has no role projection. Fetch it from Hub, never
    // infer the right to run from a local notification or a stale cache.
    const scope = storage(), generation = epoch, revision = planRevision;
    const state = read(scope), config = state.execute;
    if (!scope || !config.enabled || !inScope(state, task) || task.ownerClientId !== api()?.clientId) return;
    try {
      const fresh = await api().getTask(task.id);
      if (scope !== storage() || generation !== epoch || revision !== planRevision ||
          !sameOptions(config, read(scope).execute) || fresh.id !== task.id ||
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
    return (item.manual || config.enabled && inScope(state, item)) && sameOptions(config, item) &&
      (!(item.allowRework || item.reworkRequestId) || state.plan?.rework === true) &&
      state.jobs.some(j => j.key === item.key && j.status === item.status && j.at === item.at);
  }
  const retryRead = {ok:false, code:'DETAIL_UNAVAILABLE', reason:'未能核对需求，请检查连接'};
  const retryPreflight = {ok:false, reason:'执行机或仓库暂未就绪，请检查后重试'};
  // Only the Hub can confirm that no workflow was started. Never trust
  // retry hints from an agent, a failed POST or a local execution session.
  const transient = new Map([
    ['DEVICE_STARTING','执行机正在扫描底座'], ['DEVICE_UNAVAILABLE','执行机暂不可用'],
    ['ISSUE_UNAVAILABLE','暂时无法查询来源 Issue'], ['BRANCH_UNAVAILABLE','暂时无法读取远端分支'],
  ]);
  const preflightReasons = new Map([...transient,
    ['PROBE_UNAVAILABLE','暂时无法确认执行底座状态'],
    ['REVIEW_FAILED','自动验收失败，可在需求卡片中重试'],
    ['START_UNCONFIRMED','启动结果不明，请先核对执行记录再手动重试'],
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
        (transient.has(item.preflightCode) || ['DETAIL_UNAVAILABLE','PROBE_UNAVAILABLE'].includes(item.preflightCode)) && sameOptions(state.execute, item) &&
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
  // Only read-only preparation may return this private retry marker. Never
  // derive retry permission from a session or from an untrusted error message.
  function readFailure(error) {
    if (temporaryReadError(error)) return retryRead;
    throw error;
  }
  async function launch(item, isCurrent, begin) {
    const adapterId = item.agentId;
    const authorizedTask = task => item.reworkRequestId ? canRework(read(), task, item.reworkRequestId) :
      eligible(item.mode, task, item.manual, adapterId, item.legacyClaim);
    // A long queue can outlive a one-off confirmation. Automatic jobs have
    // ongoing consent only if the current projection still matches the job.
    if (Date.now() - item.at > 15 * 60 * 1000 && (item.manual || !tasksNow().some(t =>
      t.id === item.id && authorizedTask(t) && item.key === keyFor(item.mode, t))))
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
    if (!isCurrent() || !task || !authorizedTask(task) ||
        (item.recheckIdleClaim && !idleClaim(task)) || item.key !== keyFor(item.mode, task) ||
        item.version !== task.requirementVersion)
      return {ok:false, reason:'需求或权限已变更，请重新确认'};
    const options = {isCurrent, beforeOpen:begin, adapterId, accessMode:item.accessMode, pluginId:item.pluginId};
    if (item.mode === 'review') return review().run(task, {...options, retryOf:item.reviewAttempt});
    if (route(task) === 'issue') {
      let health;
      // A local probe cannot dispatch. Only a verified idle claim can keep
      // waiting, and every retry must pass the full Hub claim check above.
      const waitForProbe = !item.manual && idleClaim(task) &&
        {ok:false, retry:retryPreflight, code:'PROBE_UNAVAILABLE'};
      try { health = await global.soduWorkAPI?.conversationSession?.probe(adapterId); }
      catch (error) {
        if (waitForProbe && temporaryReadError(error)) return waitForProbe;
        return readFailure(error);
      }
      if (!available(adapterId, health, item.accessMode)) {
        if (waitForProbe && health && health.retryable !== false &&
            !['bad','missing','nollm','unauthed'].includes(health.state) && health.authStatus !== 'unauthed' &&
            (health.state === 'unknown' || health.authStatus === 'unknown' || health.ok === false && !health.state))
          return waitForProbe;
        return {ok:false, reason:'执行底座不可用，请重新选择'};
      }
      if (!begin()) return {ok:false, reason:'接单设置已变化'};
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
    return execute().run(task, {...options, artifactOnly:route(task) === 'artifact',
      allowRework:item.allowRework === true, reworkRequestId:item.reworkRequestId});
  }
  const pickupProblems = new Map([
    [403, '当前账号或设备无法接单，请检查项目权限'],
    [404, '项目不可用，请检查项目或服务端版本'],
    [422, '请检查接单设置中的底座和权限'],
  ]);
  async function pickup(scope, generation, state) {
    const plan = state.plan, config = state.execute, revision = planRevision;
    if (!plan || Date.now() < nextPickup) return;
    const currentPlan = () => {
      const latest = read(scope);
      return generation === epoch && revision === planRevision && ready() && storage() === scope &&
        latest.plan?.projectId === plan.projectId && latest.plan.includePool === plan.includePool &&
        sameOptions(latest.execute, config);
    };
    // Multiple websocket events (including our own claim) must not drain the pool.
    nextPickup = Date.now() + refreshMs / 2;
    let message = '项目接单暂不可用，将自动重试', phase = 'waiting';
    try {
      const health = await global.soduWorkAPI?.conversationSession?.probe(config.agentId);
      if (!available(config.agentId, health, config.accessMode)) {
        message = '执行底座暂不可用，将自动重试';
        return;
      }
      if (config.pluginId) {
        phase = 'attention';
        message = '所选插件不可用，请重新选择';
        await selectedPlugins(config.pluginId);
        phase = 'waiting';
        message = '项目接单暂不可用，将自动重试';
      }
      if (!currentPlan()) return;
      let result;
      try {
        result = await api().claimNextRequirement({projectId:plan.projectId, includePool:plan.includePool,
          agentId:config.agentId, accessMode:config.accessMode});
      } catch (error) {
        if (!currentPlan()) return;
        if (pickupProblems.has(error?.status)) {
          phase = 'attention';
          message = pickupProblems.get(error.status);
          // A changed configuration resets this delay immediately.
          nextPickup = Date.now() + 5 * refreshMs;
        } else if (error?.status === 401) message = '请检查登录状态，恢复后将继续接单';
        return;
      }
      if (!currentPlan() || result?.ok !== true) return;
      phase = result.state === 'blocked' ? 'attention' : 'running';
      if (result.state === 'claimed' && result.taskId) {
        // A claim receipt is not execution authority. Require a fresh personal
        // projection, just like a manual claim, even when the socket is late.
        message = '已接单，正在核对执行状态';
        const fresh = await api().getTask(result.taskId);
        if (!currentPlan() || fresh?.id !== result.taskId || project(fresh) !== plan.projectId) return;
        if (fresh.claimedByMe === true) enqueue(fresh);
        await Store.refreshTasks?.({reconnect:true});
      } else if (result.state === 'empty') message = '等待项目需求';
      else if (result.state === 'busy') message = '已有任务，交付后继续接单';
      else if (result.state === 'blocked') message = '请检查需求依赖、项目流程或执行机';
    } catch (_) {
      // Ambiguous POSTs are reconciled from the next task snapshot, never replayed here.
    } finally {
      if (currentPlan()) { pickupStatus = message; pickupState = phase; global.RequirementBotPanel?.sync(); }
    }
  }
  const trackedReview = j => j.mode === 'review' && j.status === 'started' && j.reviewAttempt;
  async function reconcileReviews(scope, generation, jobs) {
    // A delivery can remain pending after an accepted turn. Only a native
    // failure receipt for this exact turn unlocks an explicit card retry.
    const pending = new Map(tasksNow().filter(t => review().eligible(t)).map(t => [keyFor('review',t), t]));
    for (const job of jobs) {
      if (!trackedReview(job)) continue;
      const task = pending.get(job.key);
      if (!task || task.requirementVersion !== job.version) continue;
      const failed = await review().failed(task, job.reviewAttempt);
      if (!ready() || generation !== epoch || storage() !== scope) return;
      if (!failed || !tasksNow().some(t => t.id === job.id && t.requirementVersion === job.version &&
          review().eligible(t) && keyFor('review',t) === job.key)) continue;
      const live = read(scope);
      const current = live.jobs.find(j => trackedReview(j) && j.key === job.key &&
        j.reviewAttempt.submissionId === job.reviewAttempt.submissionId);
      if (!current) continue;
      current.status = 'blocked';
      current.preflightCode = 'REVIEW_FAILED';
      save(live, scope);
    }
  }
  async function step(scope, generation, locked = false) {
    if (!ready() || !scope || generation !== epoch || storage() !== scope) return;
    let state = read(scope);
    // A Web Lock covers the entire send. Only its next holder can know that
    // no other window is still awaiting the previous acknowledgement.
    if (locked && state.jobs.some(j => j.status === 'starting')) {
      for (const job of state.jobs) {
        if (job.status !== 'starting') continue;
        job.status = 'blocked';
        job.preflightCode = 'START_UNCONFIRMED';
        delete job.recheckIdleClaim;
      }
      if (!save(state, scope)) return;
    }
    if (state.jobs.length > 100) {
      const live = new Set(tasksNow().filter(t => ['ready','reviewing','delivering'].includes(global.Requirements.stage(t))).map(t => t.id));
      state.jobs = state.jobs.filter(j => j.status === 'waiting' || live.has(j.id) || Date.now() - j.at < 30 * 86400000);
    }
    if (state.execute.enabled || state.review.enabled) {
      const existing = new Map(state.jobs.map(j => [j.key, j]));
      for (const t of tasksNow()) {
        if (!inScope(state, t)) continue;
        const mode = global.Requirements.stage(t) === 'reviewing' ? 'review' : 'execute';
        const config = state[mode];
        const requestId = mode === 'execute' && t.workRouting?.reworkPending?.requestId;
        if (!config.enabled || !(requestId ? canRework(state, t, requestId) : eligible(mode, t, false, config.agentId))) continue;
        const next = job(mode, t, false, config, state.plan);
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
    if (!item) {
      // Reconcile once after draining the queue, not once per queued launch.
      if (state.jobs.some(trackedReview)) {
        await reconcileReviews(scope, generation, state.jobs);
        if (!ready() || generation !== epoch || storage() !== scope) return;
        state = read(scope);
      }
      return pickup(scope, generation, state);
    }
    // An interrupted read is repeatable under a current, verified automatic
    // grant. One-off decisions and legacy claims never carry over on restart.
    if (item.manual || item.legacyClaim) item.status = 'starting';
    if (!save(state, scope)) return;
    let result;
    const revision = planRevision;
    const isCurrent = () => (item.manual || revision === planRevision) && current(scope, generation, item);
    const begin = () => {
      if (!isCurrent()) return false;
      if (item.status === 'starting') return true;
      // Re-read to preserve concurrent cancellations and settings. Persist the
      // uncertain boundary before touching a native session or dispatching.
      const live = read(scope);
      const row = live.jobs.find(j => j.key === item.key && j.at === item.at && j.status === 'waiting');
      if (!row) return false;
      row.status = 'starting';
      if (!save(live, scope)) return false;
      item.status = 'starting';
      return true;
    };
    try { result = await launch(item, isCurrent, begin); }
    catch (_) { result = {ok:false, code:'START_UNCONFIRMED', reason:preflightReasons.get('START_UNCONFIRMED')}; }
    if (generation !== epoch || storage() !== scope) return;
    state = read(scope);
    const latest = state.jobs.find(j => j.key === item.key && j.at === item.at && j.status === item.status);
    if (latest) {
      const config = state[item.mode];
      const preflight = result?.retry === retryPreflight;
      const retry = !item.manual && revision === planRevision && config.enabled && sameOptions(config, item) &&
        (preflight || (result === retryRead || result === retryPreflight) && (latest.retries || 0) < 2);
      latest.status = retry ? 'waiting' : result?.ok ? 'started' : 'blocked';
      if (result?.ok) {
        latest.startedAt = Date.now();
        if (item.mode === 'review' && result.submissionId)
          latest.reviewAttempt = {sessionId:result.sessionId, submissionId:result.submissionId, timelineRevision:result.timelineRevision};
        if (item.allowRework && result.conversationId) latest.conversationId = result.conversationId;
      }
      delete latest.retryAt;
      delete latest.preflightCode;
      if (preflightReasons.has(result?.code)) latest.preflightCode = result.code;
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
  const reminded = new Map();
  const stalled = '超过 30 分钟没有进展，请核对执行记录';
  // Never use a reply's text to infer completion or failure. A stale task
  // snapshot is only a reminder, never permission to repeat an accepted send.
  function activity(mode, notify = false) {
    const state = read();
    if (!state[mode]?.enabled) return {state:'paused', reason:''};
    if (!ready()) return {state:'waiting', reason:'等待连接'};
    const reviewMode = mode === 'review', now = Date.now();
    const jobs = new Map(), revisions = new Map();
    for (const job of state.jobs) {
      if (job.mode !== mode) continue;
      jobs.set(job.key,job);
      if (job.reworkRequestId) revisions.set(job.reworkRequestId, job);
    }
    const uid = api().clientAuthSnapshot()?.user?.id;
    const priority = {running:0, waiting:1, attention:2, failed:3};
    let result = {state:'running', reason:''};
    for (const task of tasksNow()) {
      if (!inScope(state, task) || task.archivedAt || task.reviewedAt || task.status === 'cancel') continue;
      const stage = global.Requirements.stage(task);
      if (reviewMode ? !review().eligible(task) :
          !['ready','delivering'].includes(stage) || task.ownerClientId !== api().clientId ||
          task.assigneeUserId !== uid || task.canViewExecution === false) continue;
      const pending = !reviewMode && task.workRouting?.reworkPending;
      // At queue admission Hub consumes the rejection and stamps the new turn.
      const revision = !reviewMode && !pending && revisions.get(task.workRouting?.conversationTurn?.reworkRequestId);
      const key = revision && revision.id === task.id ? revision.key : keyFor(mode, task);
      const item = jobs.get(key);
      const show = (phase, reason, retryAt) => {
        if (priority[phase] > priority[result.state] || !result.taskId ||
            (phase === 'waiting' && result.state === 'waiting' && retryAt < result.retryAt))
          result = {state:phase, taskId:task.id, reason, ...(retryAt ? {retryAt} : {})};
      };
      if (pending && (!item || item.status === 'canceled')) {
        show('attention', '验收已退回，请查看修改意见');
        continue;
      }
      if (!item || item.status === 'canceled' || item.version !== task.requirementVersion) continue;
      if (item.status === 'blocked') {
        show(item.preflightCode === 'REVIEW_FAILED' ? 'failed' : 'attention', reasons.get(key) || preflightReasons.get(item.preflightCode) ||
          (pending ? '返修未启动，请查看需求详情' : '请核对执行记录'));
      } else if (item.status === 'waiting' && item.retryAt > now) {
        show('waiting', reviewMode ? '验收材料暂不可用' :
          preflightReasons.get(item.preflightCode) || '等待底座恢复', item.retryAt);
      } else if (item.status === 'started') {
        const progress = !reviewMode && global.Requirements.deliveryProgress?.(task);
        const last = Math.max(item.startedAt || item.at, Number(task.updatedAt) || 0);
        if (!reviewMode && (task.ai?.state === 'failed' || task.workRouting?.conversationTurn?.state === 'failed' ||
            task.issueDeliveryBlock === 'execution_failed')) show('failed', progress?.guidance || '请核对执行记录');
        else if (progress?.blocked || !reviewMode && task.status === 'paused')
          show('attention', progress?.text || '请核对执行记录');
        else if (now - last >= 30 * refreshMs) {
          show('attention', stalled);
          if (notify && reminded.get(key) !== last) {
            reminded.set(key, last);
            global.petSay?.(stalled);
          }
        } else show('running', item.reworkRequestId ? '自动返修中' :
          reviewMode ? '已启动自动验收' : '已启动执行');
      } else show('running', pending ? '等待自动返修' : '');
    }
    if (!result.taskId && !reviewMode && state.plan && pickupState !== 'running')
      return {state:pickupState, reason:pickupStatus, ...(pickupState === 'waiting' ? {retryAt:nextPickup} : {})};
    return result;
  }
  async function pump() {
    if (running) { again = true; return; }
    const scope = storage(), generation = epoch, state = read(scope);
    if (!state.execute.enabled && !state.review.enabled &&
        !state.jobs.some(j => j.status === 'waiting' || j.status === 'starting' || trackedReview(j))) return;
    running = true; again = false;
    try {
      if (global.navigator?.locks) await global.navigator.locks.request('requirement-bots:' + scope, () => step(scope, generation, true));
      else await step(scope, generation);
    } catch (_) { global.petSay?.('机器人已暂停，请检查需求状态'); }
    finally { running = false; if (again) schedule(); }
  }
  // Store's normal heartbeat checks connectivity, but a missed WebSocket
  // update on a healthy connection needs a fresh task snapshot.
  async function wake() {
    if (running || !authorized(api()?.clientAuthSnapshot?.()) || Store.taskState === 'loading') return;
    const scope = storage(), generation = epoch, state = read(scope);
    if (!state.execute.enabled && !state.review.enabled) {
      if (state.jobs.some(trackedReview)) schedule();
      return;
    }
    try {
      const snapshot = await Store.refreshTasks?.({ reconnect:true });
      if (snapshot?.online === false || generation !== epoch || scope !== storage()) return;
      for (const mode of ['execute','review']) activity(mode, true);
      global.RequirementBotPanel?.sync();
      schedule();
    } catch (_) { /* Store reconnects independently. Try again on the next tick. */ }
  }
  global.setInterval?.(wake, refreshMs);
  global.addEventListener('online', wake);
  for (const name of ['DOMContentLoaded','soduwork-work-task-change','soduwork-task-source','soduwork-approvals-changed','focus']) {
    global.addEventListener(name, schedule);
  }
  global.addEventListener('soduwork-data-scope-changed', () => {
    epoch++; nextPickup = 0; pickupStatus = ''; pickupState = 'running'; reasons.clear(); reminded.clear();
    global.RequirementBotPanel?.close(); schedule();
  });
  global.addEventListener('storage', event => {
    if (event.key === storage()) { global.RequirementBotPanel?.sync(); schedule(); }
  });
  global.RequirementBots = { read, configure, configurePlan, activity, planStatus:() => pickupStatus,
    validAgent, available, plugins, selectedPlugins, readFailure, eligible, enqueue, cancel, keyFor, route, ready, tasksNow,
    reason: (key, item) => reasons.get(key) ||
      preflightReasons.get((item || read().jobs.find(j => j.key === key))?.preflightCode),
    delayedClaims, retryIdle, claimed, schedule, previousReview };
})(window);
