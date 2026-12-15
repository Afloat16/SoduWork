/* Per-account, per-device opt-in. Only a successful local claim may enqueue
 * new work automatically. A task.created notification is not a claim. */
(function (global) {
  'use strict';
  const api = () => global.SoduWorkAPI;
  const storage = () => {
    const key = api()?.taskStorageKey?.('ops');
    return key && !key.endsWith('@unbound') ? key + ':requirement-bots-v1' : '';
  };
  const tasksNow = () => typeof tasks === 'undefined' ? [] : tasks.filter(global.Requirements.isRequirement);
  const ready = () => {
    const auth = api()?.clientAuthSnapshot?.();
    return typeof Store !== 'undefined' && Store.taskState === 'ready' && !!storage() &&
      !!auth?.user?.id && auth.clientId === api()?.clientId && !!auth.clientId &&
      auth.online === true && auth.requestsAllowed === true;
  };
  let epoch = 0, timer, running = false, again = false;
  const project = t => String(t.projectId || '');
  const source = t => !!(t.repositoryIssue || t.extRepo || t.requirementContent?.sourceIssue ||
    /^(github|gitlab)_issue$/.test(t.origin));
  const route = t => t.repoId ? 'issue' : source(t) || !t.assigneeUserId || t.kind === 'bug' ? 'artifact' : 'local';
  const review = () => global.RequirementBotReview;
  const execute = () => global.RequirementBotExecute;
  const active = (state, mode, task) => state[mode] === project(task);
  const keyFor = (mode, t) => JSON.stringify([mode, t.id, project(t), mode === 'review'
    ? review().key(t) : [t.requirementVersion, t.repoId || '', t.repositoryIssue?.catalogId || '', route(t)]]);
  function eligible(mode, t, manual = false) {
    if (!t?.id || t.archivedAt || !global.Requirements.isRequirement(t)) return false;
    if (mode === 'review') return !!(review()?.eligible(t) && review().key(t));
    if (t.status !== 'todo' || global.Requirements.stage(t) !== 'ready' || t.canClaim ||
        !Number.isSafeInteger(t.requirementVersion) || t.requirementVersion < 1 ||
        t.ownerClientId !== api()?.clientId || !t.ownerClientId || t.canViewExecution === false) return false;
    if (t.repoId) {
      const uid = api()?.clientAuthSnapshot?.()?.user?.id;
      return Boolean(uid && t.assigneeUserId === uid && t.projectId && t.repositoryIssue?.catalogId &&
        !t.repositoryIssue.startedAt && !t.workRouting?.issueDelivery?.runId && !t.workflow?.id);
    }
    const artifactOnly = route(t) === 'artifact';
    return (!artifactOnly || manual) && !!execute()?.eligible(t, {artifactOnly});
  }
  function read(scope = storage()) {
    try {
      const data = scope && JSON.parse(global.localStorage.getItem(scope));
      if (data && Array.isArray(data.jobs) && data.jobs.every(j => j && ['execute','review'].includes(j.mode))) return data;
    } catch (_) {}
    return { execute: null, review: null, jobs: [] };
  }
  function save(data, scope) {
    if (!scope || storage() !== scope) return false;
    try { global.localStorage.setItem(scope, JSON.stringify(data)); }
    catch (_) { global.petSay?.('无法保存机器人设置，已暂停本次操作'); return false; }
    global.RequirementBotPanel?.sync();
    return true;
  }
  function configure(mode, projectId) {
    const scope = storage(), state = read(scope);
    if (!['execute','review'].includes(mode) || !(projectId === null || typeof projectId === 'string')) return false;
    if (projectId !== null && !ready()) return false;
    state[mode] = projectId;
    state.jobs = state.jobs.filter(j => j.mode !== mode || j.manual || j.status !== 'waiting');
    if (!save(state, scope)) return false;
    schedule();
    return true;
  }
  function job(mode, task, manual) {
    return {key:keyFor(mode, task), mode, id:task.id, project:project(task),
      version:task.requirementVersion, status:'waiting', manual, at:Date.now()};
  }
  function enqueue(task, manual = false, mode = 'execute') {
    const scope = storage(), state = read(scope);
    if (!scope || !ready() || (!manual && !active(state, mode, task)) || !eligible(mode, task, manual)) return false;
    const next = job(mode, task, manual);
    const old = state.jobs.find(j => j.key === next.key);
    if (old && !(manual && ['blocked','canceled'].includes(old.status))) return false;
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
    if (!scope || !active(read(scope), 'execute', task) || task.ownerClientId !== api()?.clientId) return;
    try {
      const fresh = await api().getTask(task.id);
      if (scope !== storage() || generation !== epoch || fresh.id !== task.id ||
          project(task) !== project(fresh) || task.requirementVersion !== fresh.requirementVersion ||
          (task.repoId || '') !== (fresh.repoId || '')) return;
      enqueue(fresh);
    } catch (_) {
      if (scope === storage() && generation === epoch) global.petSay?.('已认领，未能核对执行条件，请在需求池中查看');
    }
  }
  function cancel(key) {
    const scope = storage(), state = read(scope);
    const item = state.jobs.find(j => j.key === key);
    if (item?.status !== 'waiting') return;
    item.status = 'canceled';
    save(state, scope);
  }
  function schedule() {
    if (running) { again = true; return; }
    if (timer) return;
    timer = global.setTimeout(() => { timer = null; void pump(); }, 200);
  }
  function current(scope, generation, item) {
    if (epoch !== generation || !ready() || scope !== storage()) return false;
    const state = read(scope);
    return (item.manual || state[item.mode] === item.project) &&
      state.jobs.some(j => j.key === item.key && j.status === 'starting' && j.at === item.at);
  }
  async function launch(item, isCurrent) {
    // A machine may have slept or been offline since the user queued work.
    if (Date.now() - item.at > 15 * 60 * 1000) return {ok:false, reason:'排队已超时，请重新确认'};
    const task = await api().getTask(item.id);
    if (!isCurrent() || !eligible(item.mode, task, item.manual) || item.key !== keyFor(item.mode, task) ||
        item.version !== task.requirementVersion)
      return {ok:false, reason:'需求或权限已变更，请重新确认'};
    if (item.mode === 'review') return review().run(task, {isCurrent});
    if (route(task) === 'issue') {
      const result = await api().dispatchClaimedIssue(task);
      return {ok:result?.state === 'started', reason:result?.detail || '尚未启动项目流程'};
    }
    return execute().run(task, {isCurrent, artifactOnly:route(task) === 'artifact'});
  }
  async function step() {
    if (!ready()) return;
    const scope = storage(), generation = epoch;
    if (!scope) return;
    let state = read(scope);
    if (state.jobs.length > 100) {
      const live = new Set(tasksNow().filter(t => ['ready','reviewing'].includes(global.Requirements.stage(t))).map(t => t.id));
      state.jobs = state.jobs.filter(j => j.status === 'waiting' || live.has(j.id) || Date.now() - j.at < 30 * 86400000);
    }
    if (typeof state.review === 'string') {
      const ids = new Set(state.jobs.map(j => j.key));
      for (const t of tasksNow()) {
        if (!active(state, 'review', t) || !eligible('review', t)) continue;
        const next = job('review', t, false);
        if (!ids.has(next.key)) { state.jobs.push(next); ids.add(next.key); }
      }
    }
    const item = state.jobs.find(j => j.status === 'waiting');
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
      latest.status = result?.ok ? 'started' : 'blocked';
      // Persist only the decision, keep error messages in this window.
      if (!result?.ok) reasons.set(item.key, String(result?.reason || '请查看需求详情').slice(0, 130));
      save(state, scope);
    }
    if (result?.ok && typeof Store !== 'undefined') {
      await Store.refreshTasks?.({ reconnect: true });
    }
    again = true;
  }
  const reasons = new Map();
  async function pump() {
    if (running) { again = true; return; }
    const state = read();
    if (typeof state.review !== 'string' && !state.jobs.some(j => j.status === 'waiting')) return;
    running = true; again = false;
    try {
      if (global.navigator?.locks) await global.navigator.locks.request('requirement-bots:' + storage(), step);
      else await step();
    } catch (_) { global.petSay?.('机器人已暂停，请检查需求状态'); }
    finally { running = false; if (again) schedule(); }
  }
  for (const name of ['DOMContentLoaded','soduwork-work-task-change','soduwork-task-source','soduwork-approvals-changed','focus']) {
    global.addEventListener(name, schedule);
  }
  global.addEventListener('soduwork-data-scope-changed', () => {
    epoch++; reasons.clear(); global.RequirementBotPanel?.close(); schedule();
  });
  global.addEventListener('storage', event => {
    if (event.key === storage()) { global.RequirementBotPanel?.sync(); schedule(); }
  });
  global.RequirementBots = { read, configure, eligible, enqueue, cancel, keyFor, route, ready, tasksNow,
    reason: key => reasons.get(key), claimed, schedule };
})(window);
