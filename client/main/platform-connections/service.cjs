'use strict';
const crypto = require('node:crypto');
const runtime = require('./runtime.cjs'), lifecycle = require('./account-lifecycle.cjs');
const profiles = require('./profiles.cjs');
const feishu = require('./feishu.cjs'), wecomQr = require('./wecom-qr.cjs');
const wecomAuthError = require('./wecom-auth-error.cjs');
const CLEAR = { authUrl: '', qrCode: '', userCode: '', expiresAt: 0, phase: '', account: '', conflictId:'', authIssue:'' };
function authFailure(key, error) {
  // A temporary network failure cannot establish that the grant was revoked.
  const authIssue = key === 'feishu' && error.authIssue !== 'network' && error.authIssue;
  return { ...CLEAR, state: authIssue ? 'needs_auth' : 'error', message: error.message, conflictId: error.conflictId || '',
    ...(authIssue ? { authIssue } : {}), checkedAt: new Date().toISOString() };
}
const LOCAL_ONLY = '已断开本机连接；平台侧授权未撤销，需要使用时请重新连接';
// DWS 1.0.61 allows sixteen minutes for device authorization. Leave one minute
// for credential persistence and final verification before cancelling its process.
const DINGTALK_AUTH_TIMEOUT_MS = 17 * 60 * 1000;
function create({ app, identityOf, safeStorage, shell }, { loginHint, authResult }) {
  const states = new Map(), jobs = new Map(), checks = new Map(), disconnects = new Map(), retiring = new Map();
  let revision = 0, lastEnvironment = '', closed = false;
  const id = (context, key) => [context.environment, key, context.profile.connectionId].join(':');
  const editing = new Set();
  const set = (context, key, patch) => {
    const name = id(context, key), value = { ...(states.get(name) || {}), ...patch };
    states.set(name, value); return value;
  };
  function stopJob(job) {
    if (!job) return;
    job.cancelled = true;
    for (const stop of [() => job.controller?.abort(), () => job.command?.cancel(), () => job.qr?.dispose()]) {
      try { if (stop() === false) job.stopFailed = true; } catch (_) { job.stopFailed = true; }
    }
  }
  const running = job => job.command?.child && job.command.child.exitCode === null && job.command.child.signalCode == null;
  function retire(name, map) {
    const job = map.get(name);
    if (!job) return;
    map.delete(name); stopJob(job);
    if (!retiring.has(name)) retiring.set(name, new Set());
    const pending = retiring.get(name); pending.add(job);
    const finished = () => {
      job.done = true;
      if (!running(job)) pending.delete(job);
      if (!pending.size && retiring.get(name) === pending) retiring.delete(name);
    };
    if (job.completion) job.completion.then(finished, finished);
  }
  function unfinished(name) {
    const pending = retiring.get(name);
    if (!pending) return [];
    for (const job of pending) if (job.done && !running(job)) pending.delete(job);
    if (!pending.size) retiring.delete(name);
    return [...pending];
  }
  async function waitForJobs(pending) {
    let timer;
    try {
      await Promise.race([Promise.allSettled(pending.map(job => job.completion).filter(Boolean)),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error('平台授权程序尚未确认停止，请稍后重试')), 3500); })]);
      if (pending.some(running)) throw Error('平台授权程序尚未确认停止，请稍后重试');
    } finally { clearTimeout(timer); }
  }
  async function owner(key, claim = false, input) {
    runtime.provider(key);
    const identity = await identityOf(app), environment = runtime.connectionScope(identity);
    if (lastEnvironment && lastEnvironment !== environment) {
      revision++;
      for (const name of jobs.keys()) if (name.startsWith(lastEnvironment + ':')) retire(name, jobs);
      for (const name of checks.keys()) if (name.startsWith(lastEnvironment + ':')) retire(name, checks);
      for (const [name, state] of states) if (name.startsWith(lastEnvironment + ':'))
        states.set(name, { ...state, ...CLEAR, state: state.disconnectError ? 'error' : undefined, checkedAt: '' });
      // After account switching, stop only the old environment's local proxy while preserving saved credentials.
      for (const [name, row] of states) if (name.startsWith(lastEnvironment + ':feishu:') && row.scope) {
        try { feishu.closeScope(row.scope); } catch (_) { /* Current owner remains isolated by proxy guard. */ }
      }
    }
    lastEnvironment = environment;
    const profile = profiles.resolve(app, identity, key, input, claim);
    return { identity, environment, scope: profile.scope, profile, account: runtime.scope(identity) };
  }
  async function guard(context, key, expected) {
    const current = await identityOf(app);
    if (runtime.connectionScope(current) !== context.environment ||
        !profiles.matches(app, current, key, context.scope, context.profile)) throw Error('SoduWork 账号或服务已切换，请重新连接');
    if (expected !== undefined && !lifecycle.current(app, key, context.scope, expected)) throw Error('连接操作已取消');
  }
  function readForDisplay(context, key) {
    try { return lifecycle.read(app, key, context.scope); }
    catch (error) {
      if (error.code !== lifecycle.INVALID_STATE) throw error;
      return { damaged: error.message };
    }
  }
  function commit(context, key, result) {
    if (!context.profile.draft && !Array.isArray(result.tags)) return;
    const profile = profiles.resolve(app, context.identity, key, context.profile);
    const tags = Array.isArray(result.tags) ? result.tags : profile.tags;
    if (profile.draft || JSON.stringify(tags) !== JSON.stringify(profile.tags))
      profiles.write(app, context.identity, key, profile.connectionId, tags, false, profile.generation);
  }
  // Bind destructive confirmations to the exact account, including reuse of the default slot.
  function removalToken(profile, saved) {
    if (profile.draft && !saved.registration && !saved.damaged && !saved.cleanupPending) return '';
    if (!profile.recorded && !profiles.hasAccountData(app, profile.provider, profile.scope)) return '';
    return crypto.createHash('sha256').update(JSON.stringify([profile.environment, profile.provider,
      profile.connectionId, profile.scope, profile.generation, saved.revision, !!saved.damaged])).digest('hex');
  }
  async function snapshot(context, key, inspected) {
    const info = inspected || await runtime.inspect(app, key);
    await guard(context, key);
    const saved = readForDisplay(context, key);
    const profile = profiles.resolve(app, context.identity, key, context.profile);
    const details = profiles.info(profile);
    const token = removalToken(profile, saved);
    if (token) details.removalToken = token;
    if (saved.damaged) return { ok: true, provider: key, ...details, state: 'error', added: true, connected: false,
      disconnected: false, installed: info.status === 'installed', recoveryRequired: true, message: saved.damaged };
    const cached = states.get(id(context, key)) || {};
    const job = jobs.get(id(context, key));
    const disconnected = saved.disconnected;
    const disconnectError = cached.disconnectError || (saved.cleanupPending ? '本机连接已停用，清理尚未完成，请重试断开' : '');
    const state = disconnectError ? 'error' : disconnected ? 'disconnected'
      : ['preparing', 'error'].includes(cached.state) ? cached.state
      : saved.connecting && !job ? 'needs_auth'
      : info.status === 'installed' ? (cached.state || 'needs_auth') : 'needs_setup';
    // Installed runtime support does not prove prior account authorization; persist operation history to distinguish first use from expired connections.
    const added = profile.recorded || !!saved.revision || cached.state === 'connected' || !!cached.account ||
      (key === 'feishu' && feishu.hasCredential(app, profile.scope));
    return { ok: !disconnectError, provider: key, ...details, label: info.label, version: runtime.provider(key).version, added,
      installed: info.status === 'installed', state, connected: !disconnected && !saved.connecting && state === 'connected',
      disconnected, message: disconnected ? (disconnectError || LOCAL_ONLY) : (cached.message || ''),
      ...(key === 'feishu' && state === 'needs_auth' && cached.authIssue ? { authIssue: cached.authIssue } : {}),
      ...(disconnectError ? { reason: disconnectError } : {}),
      authUrl: disconnected ? '' : cached.authUrl || '', qrCode: disconnected ? '' : job?.qr && !job.cancelled ? job.qr.read() : '',
      userCode: disconnected ? '' : cached.userCode || '', phase: disconnected ? '' : cached.phase || '',
      expiresAt: disconnected ? 0 : cached.expiresAt || 0, checkedAt: cached.checkedAt || '',
      account: disconnected ? '' : cached.account || '', conflictId:disconnected ? '' : cached.conflictId || '',
      ...(saved.recovering && saved.cleanupPending ? { recoveryRequired: true } : {}),
      ...(key === 'feishu' ? {registrationId:saved.registration?.id || feishu.registrationId(context.scope)} : {}) };
  }
  const status = async (key, input) => snapshot(await owner(key, false, input), key);
  async function refresh(key, input, afterLogin = false, prior) {
    const context = prior || await owner(key, true, input), name = id(context, key);
    if (prior) await guard(context, key);
    const saved = readForDisplay(context, key);
    if (closed || saved.damaged || saved.disconnected || states.get(name)?.disconnectError || jobs.has(name) || editing.has(name) ||
        disconnects.has(name) || (key !== 'feishu' && unfinished(name).length)) return snapshot(context, key);
    if (checks.has(name)) return checks.get(name).completion;
    const job = { controller: new AbortController(), cancelled: false, command: null };
    checks.set(name, job);
    job.completion = (async () => {
      try {
        const info = await runtime.inspect(app, key);
        if (info.status !== 'installed') return snapshot(context, key);
        await guard(context, key, saved.revision);
        if (job.cancelled) return snapshot(context, key, info);
        let result;
        if (key === 'feishu') result = await feishu.restore(app, context.identity, context.scope, safeStorage, identityOf, job.controller.signal, context.profile);
        else {
          job.command = await runtime.launch(app, key, context.scope,
            key === 'wecom' ? ['auth', 'show', '--status'] : ['auth', 'status', '--format', 'json'], { timeout: 25000 });
          if (job.cancelled) job.command.cancel();
          result = { connected: authResult(key, await job.command.completion) };
        }
        if (job.cancelled) return snapshot(context, key);
        await guard(context, key, saved.revision);
        // A prior process may have exited after browser consent but before its
        // completion callback. Only the provider's current status can settle it.
        if (saved.connecting) lifecycle.finish(app, key, context.scope, saved.revision);
        if (result.connected) commit(context, key, result);
        set(context, key, { ...CLEAR, scope: context.scope, state: result.connected ? 'connected' : 'needs_auth',
          account: result.account || '', checkedAt: new Date().toISOString(),
          message: result.description || (result.connected ? '账号授权状态已检查；具体业务权限以平台返回为准'
            : key === 'dingtalk' && afterLogin === true ? '钉钉尚未确认本机登录。请完成网页中的组织授权，再点检查连接。' : '请连接你的平台账号') });
      } catch (error) {
        if (!job.cancelled) {
          try {
            await guard(context, key, saved.revision);
            if (!job.cancelled) set(context, key, authFailure(key, error));
          }
          catch (_) { /* Discard stale results after disconnect or account switching. */ }
        }
      } finally { if (checks.get(name) === job) checks.delete(name); }
      return snapshot(context, key);
    })();
    return job.completion;
  }
  async function prepare(key, input) {
    const context = await owner(key, false, input), saved = lifecycle.read(app, key, context.scope);
    const name = id(context, key);
    if (closed || saved.cleanupPending || states.get(name)?.disconnectError || jobs.has(name) ||
        editing.has(name) || disconnects.has(name)) return snapshot(context, key);
    const pending = set(context, key, { state: 'preparing', authIssue: '', message: '正在准备官方运行环境…' });
    try {
      const info = await runtime.prepare(app, key) || await runtime.inspect(app, key);
      await guard(context, key);
      if (closed || states.get(name) !== pending || lifecycle.read(app, key, context.scope).revision !== saved.revision)
        throw Error('连接状态已变化，请重新检查');
      // A provider upgrade can leave valid credentials in the original account directory.
      states.delete(name);
      return listedAccount(context, key, info);
    } catch (error) {
      if (states.get(name) !== pending) throw error;
      states.delete(name);
      await guard(context, key);
      if (!closed && !states.has(name) && lifecycle.read(app, key, context.scope).revision === saved.revision)
        set(context, key, { state: 'error', message: error.message });
      throw error;
    }
  }
  async function connect(key, input) {
    const context = await owner(key, true, input), name = id(context, key);
    if (editing.has(name)) throw Error('正在更新平台账号，请稍后重试');
    if (disconnects.has(name)) throw Error('正在断开本机连接，请稍后重试');
    if (jobs.has(name)) return snapshot(context, key);
    if ((await runtime.inspect(app, key)).status !== 'installed') throw Error('请先准备运行环境');
    if (checks.has(name)) {
      try { await waitForJobs([checks.get(name)]); }
      catch (error) { retire(name, checks); throw error; }
    }
    if (key !== 'feishu' && unfinished(name).length) throw Error('上一次平台授权程序仍在退出，请稍后重试');
    await guard(context, key);
    if (editing.has(name)) throw Error('正在更新平台账号，请稍后重试');
    if (disconnects.has(name)) throw Error('正在断开本机连接，请稍后重试');
    if (jobs.has(name)) return snapshot(context, key);
    // A metadata edit may have completed during inspection or a pending check.
    context.profile = profiles.resolve(app, context.identity, key, context.profile);
    const previous = lifecycle.read(app, key, context.scope);
    if (previous.recovering && previous.cleanupPending) throw Error('请先完成本机断开，再重新连接');
    if (previous.disconnected) lifecycle.clear(app, key, context.scope);
    const saved = lifecycle.begin(app, key, context.scope, false);
    revision++;
    const job = { cancelled: false, controller: new AbortController(), command: null, qr: null };
    jobs.set(name, job);
    const active = () => !job.cancelled && jobs.get(name) === job && lifecycle.current(app, key, context.scope, saved.revision);
    async function failWecom(error) {
      if (!active()) return;
      try { await guard(context, key, saved.revision); if (!active()) return; }
      catch (_) { return; }
      let message = wecomAuthError.message(error);
      // Persist failures as terminal states so connecting cannot block later checks indefinitely.
      try { lifecycle.finish(app, key, context.scope, saved.revision); }
      catch (_) { message = '本机连接状态无法保存，请检查目录权限后重试'; }
      // Block reconnection while a timed-out authentication process remains alive and could still write credentials.
      if (running(job)) retire(name, jobs);
      job.qr?.dispose();
      set(context, key, { ...CLEAR, state: 'error', message, checkedAt: new Date().toISOString() });
    }
    async function failDingtalk(error) {
      if (!active()) return;
      try { await guard(context, key, saved.revision); if (!active()) return; }
      catch (_) { return; }
      let message = /超时/.test(String(error?.message || ''))
        ? '等待钉钉授权超时，请重新连接并完成网页上的全部授权步骤'
        : '钉钉授权未完成，请检查连接后重试';
      try { lifecycle.finish(app, key, context.scope, saved.revision); }
      catch (_) { message = '本机连接状态无法保存，请检查目录权限后重试'; }
      if (running(job)) retire(name, jobs);
      set(context, key, { ...CLEAR, state: 'error', message, checkedAt: new Date().toISOString() });
    }
    set(context, key, { ...CLEAR, scope: context.scope, disconnectError: '', state: 'connecting', message: '正在获取官方授权入口…' });
    if (key === 'feishu') {
      // Only the chat that started this attempt receives its cancellation marker.
      // A second dialog observing an existing job must not acquire ownership.
      if (input?.runtime === true) job.authAttemptId = crypto.randomUUID();
      job.completion = Promise.resolve().then(() => feishu.connect(app, context.identity, context.scope,
        { signal: job.controller.signal, profile: context.profile, onActivated: () => { job.activated = true; }, progress: patch => {
          if (active()) set(context, key, { state: patch.state, phase: patch.phase || '', authUrl: patch.authUrl || '',
            userCode: patch.userCode || '', expiresAt: patch.expiresAt || 0, message: patch.message || '' });
        } }, safeStorage, identityOf)).then(async result => {
        if (!active()) return;
        await guard(context, key, saved.revision);
        if (!active()) return;
        lifecycle.finish(app, key, context.scope, saved.revision);
        if (result.connected) commit(context, key, result);
        set(context, key, { ...CLEAR, state: result.connected ? 'connected' : 'error', account: result.account || '',
          checkedAt: new Date().toISOString(), message: result.description || '' });
      }).catch(async error => {
        if (!active()) return;
        try { await guard(context,key,saved.revision); } catch { return; }
        if (!active()) return;
        try { lifecycle.finish(app,key,context.scope,saved.revision); }
        catch { error = Error('本机连接状态无法保存，请检查目录权限后重试'); }
        set(context, key, authFailure(key, error));
      })
        .finally(() => { if (jobs.get(name) === job) jobs.delete(name); });
      const row = await snapshot(context, key);
      return job.authAttemptId ? { ...row, authAttemptId: job.authAttemptId } : row;
    }
    job.completion = (async () => {
    try {
      if (key === 'wecom') job.qr = wecomQr.create(app, context.scope);
      const args = key === 'wecom'
        ? ['auth', 'init', '--noninteractive', '--no-browser', '--output-qrcode', job.qr.name]
        : ['auth', 'login', '--device', '--no-browser', '--format', 'json'];
      job.command = await runtime.launch(app, key, context.scope, args, {
        timeout: key === 'dingtalk' ? DINGTALK_AUTH_TIMEOUT_MS : 300000, ...(job.qr ? { cwd: job.qr.cwd } : {}), onOutput: raw => {
          if (!active()) return;
          const hint = loginHint(key, raw);
          if (hint.authUrl) set(context, key, { state: 'awaiting_user', ...hint,
            message: key === 'wecom' ? '使用企业微信扫一扫下方二维码，并在手机上确认授权' : '打开钉钉官方授权页，按提示完成登录' });
        },
      });
      if (!active()) job.command.cancel();
      await job.command.completion.then(async result => {
        if (!active()) return;
        await guard(context, key, saved.revision);
        job.qr?.dispose(); set(context, key, CLEAR);
        if (result.code !== 0 && key === 'wecom') {
          await failWecom(result);
          return;
        }
        lifecycle.finish(app, key, context.scope, saved.revision);
        jobs.delete(name);
        if (key === 'dingtalk') set(context,key,{...CLEAR,state:'connecting',message:'正在验证钉钉本机登录状态…'});
        // DWS can persist a profile before a later login step exits with an
        // error. Verify the active profile once, after CLI output has closed.
        const checked = await refresh(key, input, true, context);
        if (key === 'dingtalk' && result.code !== 0) {
          await guard(context,key,saved.revision);
          if (checked.connected) set(context,key,{message:'网页授权未确认，本机已有可用的钉钉登录。'});
          else if (checked.state === 'needs_auth') set(context,key,{state:'error',message:'钉钉授权未完成，请检查连接后重试'});
        }
      }).catch(async error => {
        if (key === 'wecom') await failWecom(error);
        else await failDingtalk(error);
      })
        .finally(() => { if (jobs.get(name) === job) jobs.delete(name); job.qr?.dispose(); });
    } catch (error) {
      if (key === 'wecom') await failWecom(error);
      else await failDingtalk(error);
      job.qr?.dispose(); if (jobs.get(name) === job) jobs.delete(name);
      if (!job.cancelled) throw error;
    }
    })().catch(() => {});
    return snapshot(context, key);
  }
  async function cancel(key, input) {
    const context = await owner(key, false, input), name = id(context, key);
    const job = jobs.get(name);
    if (!job || input && Object.hasOwn(input, 'authAttemptId') &&
        (!job.authAttemptId || job.authAttemptId !== input.authAttemptId)) return snapshot(context, key);
    // Do not acknowledge a cancellation after the local credential commit.
    if (job.activated) {
      await job.completion;
      return snapshot(context, key);
    }
    const saved = lifecycle.read(app, key, context.scope);
    retire(name, jobs); revision++;
    lifecycle.finish(app, key, context.scope, saved.revision);
    set(context, key, { ...CLEAR, state: 'needs_auth', message: '已取消本次授权' });
    return snapshot(context, key);
  }
  async function disconnect(key, input, remove = false) {
    const context = await owner(key, !remove, input), name = id(context, key);
    if (editing.has(name) || (remove && disconnects.has(name))) throw Error('正在更新平台账号，请稍后重试');
    if (disconnects.has(name)) return disconnects.get(name);
    if (remove) {
      const { profile } = context;
      if (!input?.connectionId || !input.removalToken || !profiles.matches(app, context.identity, key, context.scope, profile) ||
          input.removalToken !== removalToken(profile, readForDisplay(context, key)) ||
          profiles.resolve(app, context.identity, key, input, true).scope !== context.scope)
        throw Error('平台账号已变化，请刷新后重新确认卸载');
      editing.add(name);
    }
    const work = (async () => {
      // Persist the revocation fence before cleanup so restarts, late success, or cleanup failure cannot reuse old authorization.
      let barrier;
      try {
        barrier = lifecycle.begin(app, key, context.scope, true,
          () => feishu.recoverRegistration(app, context.scope, safeStorage, context.profile));
      }
      catch (_) {
        retire(name, jobs); retire(name, checks);
        if (key === 'feishu') { try { feishu.closeScope(context.scope); } catch (_) { /* Report persistence failure below. */ } }
        revision++; set(context, key, { ...CLEAR, state: 'error', disconnectError: '无法保存本机断开状态，请检查文件权限后重试' });
        return { ok: false, provider: key, state: 'error', connected: false, disconnected: false,
          message: '无法保存本机断开状态，请检查文件权限后重试', reason: '本机断开尚未完成' };
      }
      revision++; set(context, key, { ...CLEAR, state: 'disconnected', disconnectError: '', message: LOCAL_ONLY });
      unfinished(name).forEach(stopJob);
      retire(name, jobs); retire(name, checks);
      const pending = unfinished(name);
      const guardCleanup = async () => {
        await guard(context, key);
        const saved = lifecycle.read(app, key, context.scope);
        if (saved.revision !== barrier.revision || !saved.disconnected || !saved.cleanupPending)
          throw Error('连接状态已变化，请重新检查');
      };
      let failure = '';
      try {
        if (key === 'feishu') feishu.closeScope(context.scope);
        // Wait only for authentication requests started by this app; do not stop or retry business tools.
        await waitForJobs(pending);
        if (pending.some(job => job.stopFailed)) throw Error('平台授权程序停止失败，请重试断开');
        await guardCleanup();
        lifecycle.clear(app, key, context.scope);
        if (remove) {
          if (key === 'feishu') await feishu.removeRegistration(context.identity, context.scope, guardCleanup,
            barrier.registration, context.profile);
          await guardCleanup();
          try { profiles.remove(app, context.identity, key, context.profile, barrier.revision); }
          catch { throw Error('本机连接配置清理未完成，请检查文件权限后重试卸载'); }
          states.delete(name);
          revision++;
          return { ok: true, removed: true, provider: key, connectionId: context.profile.connectionId };
        }
        if (key === 'feishu') await feishu.disableRegistration(context.identity, context.scope, guardCleanup,
          barrier.registration, barrier.recovering, context.profile);
        lifecycle.completeDisconnect(app, key, context.scope, barrier.revision);
      } catch (error) {
        failure = error.message || '本机连接清理尚未完成，请重试';
        if (remove && key === 'feishu' && error.registrationConflict) {
          // Leave the conflicting Hub row visible for review, including after a restart.
          try {
            await guardCleanup();
            lifecycle.requireRegistrationReview(app, context.scope, barrier.revision);
          } catch { failure = '无法保存飞书登记冲突状态，请刷新后重试卸载'; }
        }
      }
      if (failure) set(context, key, { state: 'error', disconnectError: failure });
      try { return await snapshot(context, key); }
      catch (_) { return { ok: !failure, provider: key, state: failure ? 'error' : 'disconnected', connected: false,
        disconnected: true, message: failure || LOCAL_ONLY, ...(failure ? { reason: failure } : {}) }; }
    })();
    disconnects.set(name, work);
    try { return await work; } finally {
      if (disconnects.get(name) === work) disconnects.delete(name);
      if (remove) editing.delete(name);
    }
  }
  const uninstall = (key, input) => disconnect(key, input, true);
  async function openAuth(key, input) {
    const context = await owner(key, false, input), cached = states.get(id(context, key));
    if (!jobs.has(id(context, key)) || !cached?.authUrl || (cached.expiresAt && cached.expiresAt <= Date.now()))
      throw Error('授权链接已失效，请重新连接');
    await shell.openExternal(cached.authUrl); return { ok: true };
  }
  async function listedAccount(context, key, info) {
    // A first list may race session restoration. Join the same provider check
    // instead of reporting an empty in-memory cache as revoked credentials.
    const name = id(context, key);
    if (info.status !== 'installed' || states.get(name)?.state || !profiles.hasAccountData(app, key, context.scope))
      return snapshot(context, key, info);
    await guard(context, key);
    if (closed || states.get(name)?.state) return snapshot(context, key, info);
    if (context.profile.isDefault && runtime.platformScope(app, context.identity, key, true) !== context.scope)
      throw Error('SoduWork 账号或服务已切换，请重新连接');
    return refresh(key, context.profile, false, context);
  }
  async function list(key, expectedScope) {
    const context = await owner(key);
    if (expectedScope && expectedScope !== context.account) throw Error('SoduWork 账号已切换，请重新选择');
    const info = await runtime.inspect(app, key);
    const items = await Promise.all(profiles.ids(app, context.identity, key).map(async connectionId => {
      const profile = profiles.resolve(app, context.identity, key, { connectionId });
      const row = await listedAccount({ ...context, profile, scope: profile.scope }, key, info);
      // Challenge URLs and device codes belong only to the active authorization prompt.
      const { authUrl, userCode, qrCode, ...summary } = row;
      return summary;
    }));
    await guard(context, key);
    return { ok: true, items };
  }
  async function createConnection(key, input = {}) {
    const context = await owner(key, true), name = id(context, key);
    const available = !states.get(name)?.connected && !jobs.has(name) && !disconnects.has(name);
    const connectionId = profiles.create(app, context.identity, key, input.tags === undefined ? [] : input.tags, available);
    const profile = profiles.resolve(app, context.identity, key, { connectionId });
    revision++;
    return snapshot({ ...context, profile, scope: profile.scope }, key);
  }
  async function update(key, input) {
    const context = await owner(key, false, input), name = id(context, key);
    const { normalize } = require('../../core/connector-tags');
    const tags = normalize(input.tags);
    const expected = input.originalTags === undefined ? context.profile.tags : normalize(input.originalTags);
    profiles.checkTags(context.profile.tags, expected, tags);
    if (editing.has(name) || jobs.has(name) || checks.has(name) || disconnects.has(name))
      throw Error('正在更新平台账号，请稍后重试');
    editing.add(name);
    try {
      const saved = lifecycle.read(app, key, context.scope);
      if (!context.profile.recorded && !saved.revision && !states.get(name)?.connected &&
          !(key === 'feishu' && feishu.hasCredential(app, context.scope)))
        throw Error('当前平台账号不存在或已切换，请重新选择');
      if (key === 'feishu') {
        const binding = saved.registration || feishu.recoverRegistration(app, context.scope, safeStorage, context.profile);
        if (binding) await feishu.updateTags(context.identity, context.scope, context.profile, binding, tags, expected,
          () => guard(context, key));
      }
      await guard(context, key);
      profiles.checkTags(profiles.resolve(app, context.identity, key, input).tags, expected, tags);
      profiles.write(app, context.identity, key, context.profile.connectionId, tags, context.profile.draft, context.profile.generation);
      revision++;
      return await snapshot(context, key);
    } finally { editing.delete(name); }
  }
  async function discard(key, input) {
    const context = await owner(key, false, input), name = id(context, key);
    if (!input?.draftToken || input.draftToken !== context.profile.generation)
      throw Error('当前平台账号不存在或已切换，请重新选择');
    if (!context.profile.draft || states.get(name)?.state === 'connected' || removalToken(context.profile, readForDisplay(context, key)))
      throw Error('请通过断开连接管理已授权账号');
    if (editing.has(name) || disconnects.has(name)) throw Error('正在更新平台账号，请稍后重试');
    editing.add(name);
    try {
      retire(name, jobs); retire(name, checks);
      await waitForJobs(unfinished(name));
      await guard(context, key);
      if (removalToken(context.profile, readForDisplay(context, key))) throw Error('请通过断开连接管理已授权账号');
      if (key === 'feishu') feishu.closeScope(context.scope);
      profiles.discard(app, context.identity, key, context.profile);
      states.delete(name);
      revision++;
      return { ok: true };
    } finally { editing.delete(name); }
  }
  const active = new Set();
  async function cli(context, key, register) {
    const { revision } = lifecycle.read(app, key, context.scope);
    const authorize = async () => {
      await guard(context, key, revision);
      const current = states.get(id(context, key));
      if (closed || current?.state !== 'connected' || !current.checkedAt || current.disconnectError ||
          lifecycle.read(app, key, context.scope).connecting) throw Error('平台授权已变化');
    };
    return require('./command-broker.cjs').issue({ app, key, scope: context.scope, authorize, register, active });
  }
  const usage = '。仅追加一个 JSON 字符串参数 {"args":["--help"]}，将数组换成官方 CLI 业务参数。' +
    '无需登录或指定账号，禁止读取凭据。所有命令仍走终端审批。发送、删除或修改数据须由用户授权，回执未知时不要重复执行。';
  async function guide(key, input, register) {
    if (!Object.hasOwn(runtime.LABELS, key)) return '';
    const context = await owner(key, true, input);
    const checked = await refresh(key, input, false, context);
    await guard(context, key);
    if (!checked.connected) throw Error('请先在「插件 → 连接器 → 平台账号」完成连接账号；' + (checked.message || ''));
    if (key === 'feishu') return '飞书连接由当前账号的连接器页面管理，仅使用本轮授权的 ' + checked.registrationName + ' MCP。凭据不在聊天中填写。';
    return '本轮 ' + runtime.LABELS[key] + ' CLI 业务命令前缀数组：' + await cli(context, key, register) + usage;
  }
  async function conversationGuide(expectedScope, selected, register) {
    if (selected === null) return '';
    const guides = [];
    for (const key of ['wecom', 'dingtalk']) {
      if (selected && (!Object.hasOwn(selected, key) || selected[key] === null)) continue;
      const context = await owner(key, false, selected ? { connectionId: selected[key] } : {});
      if (context.account !== expectedScope) return '';
      const cached = states.get(id(context, key)), saved = lifecycle.read(app, key, context.scope);
      if (saved.disconnected || saved.connecting || cached?.disconnectError || cached?.state !== 'connected' || !cached.checkedAt) continue;
      guides.push(runtime.LABELS[key] + ' CLI 业务命令前缀数组：' + await cli(context, key, register) + usage);
      await guard(context, key);
    }
    return guides.join('\n');
  }
  function close() {
    closed = true;
    for (const cleanup of active) cleanup();
    for (const job of jobs.values()) stopJob(job);
    for (const job of checks.values()) stopJob(job);
    for (const pending of retiring.values()) for (const job of pending) stopJob(job);
    jobs.clear(); checks.clear(); retiring.clear(); feishu.closeAll(); revision++;
  }
  return { status, refresh, prepare, connect, cancel, disconnect, uninstall, openAuth, list, create: createConnection, update, discard,
    guide, conversationGuide, close, revision: () => revision };
}
module.exports = { create };
