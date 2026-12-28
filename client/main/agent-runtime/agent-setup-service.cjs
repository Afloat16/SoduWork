'use strict';

const deviceAuth = require('../device-auth-request');
const { receipt } = require('./agent-setup-receipt.cjs');

const RUNNER = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/;
const KEY = /^[a-z][a-z0-9-]{0,39}$/;
const JOB = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;
const SETUP_WAIT_MS = 30 * 60 * 1000;
const actions = ['list', 'inspect', 'install', 'update', 'configure', 'probe', 'status'];
const scopes = ['current-instance', 'bound-runner', 'personal-cloud'];
const states = ['ready', 'ok', 'missing', 'broken', 'bad', 'nollm', 'needmodel', 'unknown', 'unauthed', 'disabled', 'setup'];
const problem = (state, message) => ({ state, message });

const phases = new Map([
  ['prepare', '准备运行环境'], ['install', '安装软件包'], ['supplement', '补齐依赖'],
  ['verify', '校验安装和启动'], ['activate', '启用新版本'],
]);
const failures = new Map([
  ['network', '下载失败，请检查所选执行机的网络、代理和软件源。'],
  ['permission', '写入受限，请检查安装目录权限。'], ['disk', '磁盘空间不足，请清理空间。'],
  ['cache', '离线缓存缺少所需软件包。'], ['engine', '运行环境版本不符合软件包要求。'],
  ['timeout', '安装命令超时，请检查执行机状态。'],
]);

function installationProgress(operation, raw) {
  const result = { state: 'running', operation, progressLines: Array.isArray(raw.lines) ? raw.lines.length : 0 };
  const phase = phases.get(raw.phase);
  if (!phase) return { ...result, message: '作业正在执行，等待执行机报告进度。' };
  const elapsed = raw.elapsedSeconds, idle = raw.idleSeconds;
  const timed = Number.isSafeInteger(elapsed) && elapsed >= 0 && elapsed <= 31536000;
  const recent = timed && Number.isSafeInteger(idle) && idle >= 0 && idle <= elapsed;
  const activity = !recent ? '正在等待新进展' : idle === 0 ? '刚有新进展' : '距上次活动 ' + idle + ' 秒，等待新进展';
  return { ...result, phase: raw.phase, ...(timed ? { elapsedSeconds: elapsed } : {}),
    ...(recent ? { idleSeconds: idle } : {}),
    message: '正在' + phase + (timed ? '，已用 ' + elapsed + ' 秒' : '') + '。' + activity + '。' };
}

function installationFailure(operation, raw) {
  const phase = phases.get(raw.phase) || (operation === 'update' ? '更新' : '安装');
  const reason = failures.get(raw.failureKind) || '请在所选执行机的底座详情中查看作业记录。';
  const exit = Number.isInteger(raw.code) && raw.code > 0 && raw.code <= 255 ? '（退出码 ' + raw.code + '）' : '';
  return { state: 'done', operation, ok: false, message: phase + '失败' + exit + '。' + reason };
}

function installationResult(job, inspected) {
  const operation = job.action, state = inspected.runtimeState;
  const dependency = inspected.dependencyEnvironment;
  const versionPending = operation === 'update' && (
    (inspected.catalogVersion && inspected.version !== inspected.catalogVersion) ||
    (dependency?.installedVersion && dependency.installedVersion !== dependency.version));
  if (!inspected.installed || versionPending || !['ready', 'ok', 'unauthed', 'nollm', 'needmodel'].includes(state)) {
    const reason = state === 'broken' ? '复查仍显示底座损坏' : versionPending ? '版本尚未确认' : '运行状态尚未确认';
    return { state: 'unverified', operation, ok: false, next: 'inspect',
      message: '作业已结束，' + reason + '。请重新检查所选执行机，不要自动重复安装。' };
  }
  const label = operation === 'update' ? '已核对更新后的版本和安装状态。' : '已核对安装状态。';
  return { state: 'done', operation, ok: true, runtimeState: state, next: inspected.next,
    message: label + inspected.message };
}

function valid(input) {
  if (!input || !actions.includes(input.action)) return false;
  if (input.action === 'list') return Object.keys(input).length === 1;
  return typeof input.runnerId === 'string' && RUNNER.test(input.runnerId) &&
    typeof input.agentKey === 'string' && KEY.test(input.agentKey) &&
    (input.action === 'configure' ? require('./agent-setup-configuration.cjs').valid(input) :
      Object.keys(input).every(k => ['action', 'runnerId', 'agentKey'].includes(k)));
}

function manageable(machine) {
  return machine && machine.online !== false && machine.eligible !== false &&
    machine.canManage !== false && !machine.deploymentRestricted && machine.mode !== 'disabled';
}

function scopeOf(machine) {
  return machine.scope || (machine.isCurrentDevice === true ? 'current-instance' : '');
}

function plan(agent, machine, privateModel) {
  const state = agent.setupState || agent.displayState || agent.state;
  const dependency = agent.dependencyEnvironment;
  const installed = agent.installed === true;
  const manageablePackage = ['managed', 'npm'].includes(agent.installer) && !agent.bundled &&
    agent.installSupported !== false && dependency?.supported !== false;
  const canUpdate = installed && manageablePackage && (agent.canUpdate ?? (agent.verFrom === 'managed' || agent.canUninstall === true));
  const info = { installed, canUpdate, runtimeState: states.includes(state) ? state : 'unknown' };
  if (typeof agent.version === 'string' && /^[\w.+-]{1,80}$/.test(agent.version)) info.version = agent.version;
  if (typeof agent.catalogVersion === 'string' && /^[\w.+-]{1,80}$/.test(agent.catalogVersion)) info.catalogVersion = agent.catalogVersion;
  if (dependency?.scope === 'agent' && ['node', 'python'].includes(dependency.runtime) &&
      /^\d+\.\d+\.\d+$/.test(dependency.version || '')) {
    info.dependencyEnvironment = { scope: 'agent', runtime: dependency.runtime, version: dependency.version };
    if (/^\d+\.\d+\.\d+$/.test(dependency.installedVersion || '')) {
      info.dependencyEnvironment.installedVersion = dependency.installedVersion;
    }
  }
  let next = 'none', message;
  if (privateModel?.unavailable) message = '本机默认模型已不可用，请在底座管理页重新选择模型。';
  else if (info.installed && state !== 'broken') {
    if (state === 'unauthed') message = '此底座需要厂商账号，请在所选执行机的底座详情中完成授权。';
    else if ((agent.modelGone || ['nollm', 'needmodel'].includes(state)) && !privateModel?.model) message = '请在底座管理页选定可用模型。';
    else if (['unknown', 'disabled', 'setup'].includes(info.runtimeState)) message = '请先在底座详情核对配置和权限，再检查状态。';
    else { next = 'probe'; message = '底座已安装，可以在这台执行机上运行一次真实测试。'; }
  } else if (agent.key === 'museapp') message = '请在所选 Runner 配置 MuseApp receptionist 服务地址，再重新检查。';
  else if (agent.installSupported === false || dependency?.supported === false) message = '当前执行机的平台没有可用的受管安装包，请查看底座详情中的厂商说明。';
  else if (agent.installer === 'manual') message = '请按管理页底座详情中的厂商说明安装，再检查这台执行机。';
  else if (agent.installable === false || !['managed', 'npm'].includes(agent.installer) ||
      !['missing', 'broken'].includes(state)) message = '请在底座管理页核对当前安装状态。';
  else if (agent.installer === 'npm' && dependency?.scope !== 'agent' && machine.env?.ok === false) message = '请先检查所选执行机的 Node.js 与 npm 环境。';
  else { next = 'install'; message = state === 'broken' ? '可在所选执行机修复此底座。' : '可在所选执行机安装此底座。'; }
  return { ...info, next, message };
}

// A receipt can be reused only for the runtime and model that actually ran.
// Keep this comparison local to the session. It never needs a credential or URL.
function probeContext(agent, local) {
  return JSON.stringify([agent.version, agent.bin, agent.runtimeRevision, agent.configRevision,
    agent.installed, agent.dependencyEnvironment?.installedVersion, agent.authStatus, agent.model,
    agent.modelEffective, agent.modelProviderId, agent.modelGone,
    local?.unavailable, local?.revision, local?.model?.modelRef, local?.model?.catalogRevision]);
}

function localSelection(identity, agent) {
  if (agent.modelPick !== true) return null;
  const defaults = require('../local-agent-model-store.cjs'), models = require('../local-model-store.cjs');
  if (!defaults.configured()) return null;
  const saved = defaults.fromIdentity(identity, agent.key);
  if (saved.unavailable) return { unavailable: true };
  const reference = saved.configured ? saved.modelName :
    (!agent.modelProviderId && (!agent.model || (agent.modelGone && !agent.managedProvider)) &&
      models.get().usable?.[0]?.name);
  if (!reference) return null;
  const model = models.resolve(reference);
  return model?.modality === 'chat' && model.localOnly ? { model, revision: saved.revision } : { unavailable: true };
}

// Each instance belongs to one signed-in Pi conversation. Only this host code
// receives Hub data, provider credentials and the raw job ID returned by Runner.
function create({ identity, current, app, sessionId, request = deviceAuth.fetchWithDeviceAuthRetry,
  privateSelection = localSelection, privateProbe = require('../local-agent-probe.cjs').run,
  pollWindowMs = 12000 }) {
  const jobs = new Map(), configurations = new Map(), submitting = new Set();
  const lifetime = deviceAuth.grantLifetime(identity);
  async function run(input, signal, checkSession = () => {}, turnId = '') {
    if (!valid(input)) return problem('invalid', '请提供有效的操作、执行机 ID 与底座 key。');
    const { action, runnerId, agentKey } = input;
    const target = JSON.stringify([runnerId, agentKey]);
    const abort = AbortSignal.any([signal, lifetime, AbortSignal.timeout(330000)].filter(Boolean));
    const check = () => { abort.throwIfAborted(); checkSession(); };
    async function currentIdentity() {
      check();
      const active = await current();
      check();
      if (!active?.session || active.hub !== identity.hub || active.clientId !== identity.clientId ||
          deviceAuth.accountScopeKey(active) !== deviceAuth.accountScopeKey(identity)) throw Error('scope');
      return active;
    }
    async function json(path, body, method = body ? 'POST' : 'GET') {
      const active = await currentIdentity();
      const response = await request(active, active.hub.replace(/\/+$/, '') + '/api/v1/' + path, {
        method, redirect: 'error',
        signal: AbortSignal.any([abort, AbortSignal.timeout(90000)]),
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      check();
      if (!response.ok) { await response.body?.cancel?.(); throw Object.assign(Error('Hub'), { status: response.status }); }
      const result = await response.json(); check(); return result;
    }
    async function permittedCloudIds() {
      const inventory = await json('cloud-environments');
      return new Set((inventory.environments || []).filter(env => env.online === true && env.canManage === true && manageable(env)).map(env => env.id));
    }
    async function available(rows) {
      const selected = (Array.isArray(rows) ? rows : []).filter(row => row && typeof row.runnerId === 'string' &&
        RUNNER.test(row.runnerId) && (!runnerId || row.runnerId === runnerId) && row.execution === 'runner' &&
        scopes.includes(scopeOf(row)) && manageable(row));
      if (!selected.some(row => scopeOf(row) === 'personal-cloud')) return selected;
      const permitted = await permittedCloudIds();
      return selected.filter(row => scopeOf(row) !== 'personal-cloud' || permitted.has(row.runnerId));
    }
    let old = jobs.get(target), saved;
    const inventoryPath = 'agent-setup' + (runnerId ? '?runnerId=' + encodeURIComponent(runnerId) : '');
    async function verifyInstallation(job) {
      // The Runner refreshes its inventory on terminal job reads. Give a stale
      // first inventory one more read, never another installation request.
      for (let attempt = 0; attempt < 2; attempt++) {
        const machines = await available((await json(inventoryPath)).machines);
        await currentIdentity();
        const machine = machines.length === 1 && scopeOf(machines[0]) === job.scope ? machines[0] : null;
        const agents = machine?.agents?.filter(a => a.key === agentKey);
        if (jobs.get(target) !== job || agents?.length !== 1)
          return problem('unavailable', '无法复核原执行机上的底座，请重新检查。');
        const agent = agents[0];
        const local = job.scope === 'current-instance' && agent.modelPick && agent.installed
          ? privateSelection(identity, agent) : null;
        const result = installationResult(job, plan(agent, machine, local));
        if (result.ok || attempt) return job.result = result;
      }
    }
    const staleProbe = () => problem('stale', '测试期间模型或底座配置已变化，请重新测试当前选择。');
    async function status(job, machine) {
      if (!job) return problem('no-job', '本会话尚未在此执行机为该底座提交作业。');
      if (job.restored) {
        const machines = machine ? [machine] : await available((await json(inventoryPath)).machines);
        await currentIdentity();
        if (machines.length !== 1 || scopeOf(machines[0]) !== job.scope ||
            machines[0].agents?.filter(agent => agent.key === agentKey).length !== 1)
          return problem('denied', '请核对原执行机和底座的管理权限，未重新提交作业。');
        job.restored = false;
        job.turnId = turnId;
      }
      if (job.completed) return verifyInstallation(job);
      if (job.result) return job.stale ? staleProbe() : job.result;
      const raw = await json('agent-setup/job/' + encodeURIComponent(job.id));
      await currentIdentity();
      if (jobs.get(target) !== job) return problem('lost', '作业已变更，请重新检查底座状态。');
      if (raw.key !== agentKey || raw.action !== job.action || raw.id !== job.id.split('|')[2] ||
          !['running', 'done'].includes(raw.state)) {
        return job.result = problem('lost', '执行机返回了不匹配的作业，请重新检查安装状态。');
      }
      // Limit automatic polling, not the Runner job. A later check can still see completion.
      if (raw.state === 'running' && action === 'status' && job.waitUntil && Date.now() >= job.waitUntil)
        return problem('wait-timeout', '已等待 30 分钟，作业仍在执行。请停止轮询，告知用户稍后在底座详情中查看进度，无需重新提交。');
      if (job.action !== 'probe') {
        if (raw.state === 'running') {
          const progress = installationProgress(job.action, raw);
          if (job.volatile) progress.message += ' 进度仅可在当前会话查询。';
          return progress;
        }
        if (raw.ok !== true) return job.result = installationFailure(job.action, raw);
        job.completed = true;
        return verifyInstallation(job);
      }
      if (raw.state !== 'done') return { state: 'running', operation: job.action,
        progressLines: Array.isArray(raw.lines) ? raw.lines.length : 0,
        message: '作业正在执行，可使用 status 查询进度。' };
      if (job.stale) return job.result = staleProbe();
      const ok = raw.ok === true;
      return job.result = { state: 'done', operation: job.action, ok, probeKind: 'agent-execution',
        message: ok ? '底座在所选执行机上的真实测试已通过。' : '底座实测失败，请查看管理页的账号与模型配置。' };
    }
    const mutation = ['configure', 'install', 'update', 'probe'].includes(action);
    if (mutation && submitting.has(target)) return problem('running', '这台执行机的底座正在处理本会话的请求。');
    if (mutation) submitting.add(target);
    let posting = false, reserved = false;
    try {
      check();
      if (action !== 'list' && action !== 'inspect') {
        saved = receipt(app, identity, sessionId, runnerId, agentKey);
        if (saved && ['install', 'update'].includes(action)) {
          reserved = saved.begin();
          if (!reserved) return problem('running', '原会话正在提交作业，请稍后查询进度。');
        }
        if (saved && (!old || (reserved && old.result))) {
          await currentIdentity();
          const active = jobs.get(target);
          const prior = active && !active.result ? active : saved.read();
          if (prior) {
            old = prior;
            jobs.set(target, old);
          }
        }
      }
      if (action === 'status') {
        // Runner's job endpoint checks current ownership. Poll without running
        // installation detection for every available agent on every iteration.
        await currentIdentity();
        if (old?.scope === 'personal-cloud' && !(await permittedCloudIds()).has(runnerId))
          return problem('denied', '当前账号无权访问所选云端执行机的作业。');
        let result = await status(old);
        const until = Date.now() + (old?.action === 'probe' ? pollWindowMs : 0);
        while (old?.id && result.state === 'running' && Date.now() < until) {
          await require('node:timers/promises').setTimeout(Math.min(1500, until - Date.now()), undefined, { signal: abort });
          result = await status(old);
        }
        // Only a terminal probe needs a fresh selection check. A user can
        // change the default outside this conversation while the CLI runs.
        if (!old?.context || result.state !== 'done') return result;
      }
      const inventory = await json(inventoryPath);
      const machines = await available(inventory.machines);
      if (action === 'list') return { state: 'inventory', machines: machines.map(row => ({
        runnerId: row.runnerId, scope: scopeOf(row),
        label: String(row.label || row.runnerId).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 80),
        agentKeys: (row.agents || []).map(a => a.key).filter(k => typeof k === 'string' && KEY.test(k)) })) };
      if (machines.length !== 1) return problem('unavailable', '找不到有管理权限的所选执行机，请检查连接与账号。');
      const machine = machines[0], agent = machine.agents?.find(a => a.key === agentKey);
      if (!agent) return problem('unavailable', '这台执行机未报告该底座，请检查执行机连接与目录。');
      let local = null;
      if (scopeOf(machine) === 'current-instance' && agent.modelPick === true && agent.installed === true) {
        local = privateSelection(identity, agent);
      }
      const selection = action === 'probe' || old?.context ? probeContext(agent, local) : undefined;
      if (old?.context && old.context !== selection) old.stale = true;
      if (action === 'status') return old.stale || jobs.get(target) !== old ? staleProbe() : old.result;
      const context = action === 'probe' ? selection : undefined;
      const inspected = plan(agent, machine, local);
      if (old?.completed) {
        if (old.scope !== scopeOf(machine)) return problem('unavailable', '执行机范围已变化，请重新检查。');
        old.result = installationResult(old, inspected);
      }
      if (action === 'inspect') return { state: 'inspected', ...inspected,
        ...require('./agent-setup-configuration.cjs').capabilities(machine, agent, local) };
      if (old && !old.result) return await status(old, machine);
      // A model may ask twice with new SDK call IDs after seeing the successful
      // receipt. A new user turn can intentionally run the same test again.
      if (turnId && turnId === old?.turnId && old.result && !old.stale &&
          (old.requested === action || (['install', 'update'].includes(old.action) && ['install', 'update'].includes(action))))
        return old.result;
      if (old?.result?.state === 'uncertain' && !(old.requested === 'install' && inspected.installed)) return old.result;
      if (action === 'configure') {
        if (!inspected.installed) return { state: 'guidance', ...inspected };
        const choice = JSON.stringify([input.modelSource, input.modelName, input.provider]);
        const previous = configurations.get(target);
        if (turnId && turnId === previous?.turnId && choice === previous.choice) return previous.result;
        const result = await require('./agent-setup-configuration.cjs').run({
          input, identity, machine, agent, models: inventory.models || [], check, currentIdentity, json });
        if (old?.action === 'probe' && ['configured', 'conflict'].includes(result.state)) jobs.delete(target);
        if (result.state === 'conflict') configurations.delete(target);
        else if (turnId && ['configured', 'awaiting-user'].includes(result.state)) configurations.set(target, { turnId, choice, result });
        return result;
      }
      if (action === 'update') {
        if (!inspected.canUpdate) return { ...inspected, state: 'guidance', message: agent.bundled
          ? '此底座随 SoduWork 更新，请通过客户端更新获取新版本。'
          : !inspected.installed ? inspected.message : '此底座使用外部安装或当前平台不支持升级，请通过原安装渠道更新。' };
        const dependency = inspected.dependencyEnvironment;
        const needsInterpreter = dependency?.installedVersion && dependency.installedVersion !== dependency.version;
        if (!needsInterpreter && inspected.runtimeState !== 'broken' &&
            inspected.catalogVersion && inspected.version === inspected.catalogVersion)
          return { state: 'done', operation: 'update', ok: true, version: inspected.version,
            message: '当前已是 SoduWork 支持的目录版本。' };
      } else if (inspected.next !== action) return { state: 'guidance', ...inspected };
      if (action === 'probe' && local?.model) {
        const record = { action, requested: action, turnId, context, scope: scopeOf(machine),
          result: problem('running', '本机正在测试此底座。') };
        const assertCurrent = (runtime = agent) => {
          check();
          const live = runtime?.installed === true && runtime.modelPick === true ? privateSelection(identity, runtime) : null;
          if (record.stale || !live?.model || probeContext(runtime, live) !== context || live.model.name !== local.model.name ||
              live?.model?.baseUrl !== local.model.baseUrl || live?.model?.key !== local.model.key) {
            record.stale = true;
            throw Error('model changed');
          }
        };
        jobs.set(target, record);
        try {
          const result = await privateProbe({ runner: require('../runner-runtime'), agentId: agentKey, model: local.model, assertCurrent });
          // The Runner receipt describes the installation at launch. Recheck once
          // at completion, without fetching the inventory on every private poll.
          const latest = await available((await json(inventoryPath)).machines);
          const device = latest.length === 1 && scopeOf(latest[0]) === 'current-instance' ? latest[0] : null;
          assertCurrent(device?.agents?.find(a => a.key === agentKey) || null);
          return record.result = { state: 'done', ok: result.ok === true, operation: 'probe', probeKind: 'agent-execution',
            message: result.ok === true ? '本机私有模型与底座实测通过。' : '本机私有模型与底座实测失败。' };
        } catch (error) {
          if (record.stale) return record.result = staleProbe();
          record.result = problem('interrupted', '本地测试已中断，请重新检查。');
          throw error;
        }
      }
      const op = action === 'install' && inspected.runtimeState === 'broken' ? 'update' : action;
      posting = true;
      const started = action === 'probe' ? await json('agent-setup/probe', { runnerId, key: agentKey, model: '' })
        : await json('agent-setup/install', { runnerId, key: agentKey, action: op,
          ...(agentKey === 'codex' && op !== action ? { repair: true } : {}) });
      const parts = typeof started.jobId === 'string' ? started.jobId.split('|') : [];
      if (parts.length !== 3 || parts[0] !== 'runner' || parts[1] !== runnerId || !JOB.test(parts[2])) throw Error('job');
      const job = { id: started.jobId, action: op, requested: action, turnId, context, scope: scopeOf(machine),
        waitUntil: op === 'install' || op === 'update' ? Date.now() + SETUP_WAIT_MS : undefined };
      jobs.set(target, job);
      posting = false;
      if (op !== 'probe' && saved) {
        try { saved.save(job); }
        catch { job.volatile = true; }
      }
      return { state: 'running', operation: op, message: op === 'probe'
        ? '作业已提交到所选执行机，请使用 status 查询结果。' : '已提交，正在等待执行机报告进度。' };
    } catch (error) {
      if ([401, 403].includes(error.status)) return problem('denied', '账号身份已失效或没有管理这台执行机的权限。');
      if (error.status === 410 && old) return old.result = problem('lost', '执行机已清理此作业，请重新检查底座状态。');
      if (error.status === 404 && action === 'status') return problem('unavailable', '执行机目前不在线或无法访问。恢复连接后可继续查询本会话的作业。');
      if (posting && ![400, 404, 409, 422].includes(error.status)) {
        const result = problem('uncertain', '提交回执不完整。请在管理页核对作业或重新检查安装状态，避免重复执行。');
        jobs.set(target, { action, requested: action, turnId, result }); return result;
      }
      return problem('unavailable', '无法核对所选执行机的状态或会话权限，请重新检查。');
    } finally {
      if (reserved) saved.end();
      if (mutation) submitting.delete(target);
      if (saved && old?.id && old.action !== 'probe' && old.result && !old.volatile) {
        try { saved.clear(old); }
        catch { /* Leave the original receipt for a read-only status check after restart. */ }
      }
    }
  }
  return { run };
}

module.exports = { actions, valid, create };
