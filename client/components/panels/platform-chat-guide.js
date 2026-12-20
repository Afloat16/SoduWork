/* Keep device authorization in a transient conversation prompt. Only the
 * platform bridge may open the provider page or validate a completed login. */
(function (global) {
  'use strict';
  const t = text => global.SoduWorkI18n?.translateText?.(text) || text;
  const pending = state => ['connecting', 'awaiting_user'].includes(state);
  const codeOf = row => /^[a-z0-9]{4,16}(?:-[a-z0-9]{4,16})?$/i.test(row.userCode || '') ? row.userCode : '';

  async function start(flow, provider, connectionId, createdHere = false, draftToken) {
    const api = global.soduWorkAPI?.platformConnections;
    if (provider !== 'dingtalk' || !api)
      return flow.finish('当前客户端无法连接钉钉，请更新客户端。', '', false);
    const scope = () => global.SoduWorkAPI.taskStorageKey('ops');
    const owner = scope();
    const target = { connectionId, ...(draftToken && { draftToken }) };
    let timer, epoch = 0, closed = false, started = false, autoOpen = false, prompt, challenge;
    const live = version => !closed && version === epoch && flow.current() && owner === scope();
    const check = { id: 'check', label: '检查连接', aliases: ['已授权', '已登录', 'done'], run: () => request('refresh') };
    const connect = { id: 'start', label: '连接钉钉账号', aliases: ['连接', '继续', 'connect'],
      primary: true, run: () => request('connect') };
    const open = { id: 'open', label: '打开钉钉官方授权页', primary: true,
      aliases: ['打开', '重新打开', 'open'], run: () => request('openAuth') };

    async function invoke(action) {
      const result = connectionId ? await api[action](provider, target) : await api[action](provider);
      if (connectionId && action !== 'openAuth' && result?.connectionId !== connectionId) throw Error();
      if (result?.ok !== true || (action !== 'openAuth' && result.provider !== provider)) throw Error();
      return result;
    }
    async function cancelOwnJob() {
      if (!started || owner !== scope()) return;
      started = false;
      try {
        // Never cancel a login that was already in progress when the guide opened or has finished.
        const row = await invoke('status');
        if (owner === scope() && pending(row.state) && !row.connected &&
            (!challenge || row.authUrl === challenge)) await invoke('cancel');
      } catch { /* A stale account cannot cancel another account's login. */ }
    }
    flow.onDispose(() => {
      closed = true;
      clearTimeout(timer);
      void cancelOwnJob().then(async () => {
        if (!createdHere || !draftToken || !connectionId || owner !== scope() || !api.discard) return;
        const result = await api.discard(provider, target);
        if (result?.ok && owner === scope()) await global.SoduWorkPlatformDirectory?.load({force:true});
      }).catch(() => {});
    });
    function watch(version) {
      if (live(version)) timer = setTimeout(() => request('status'), 1000);
    }
    function waiting(row, version) {
      if (row.state === 'awaiting_user' && row.authUrl) {
        if (challenge && challenge !== row.authUrl) started = autoOpen = false;
        challenge = row.authUrl;
        if (autoOpen) return request('openAuth');
        const code = codeOf(row);
        const detail = [t('请在钉钉官方网页完成登录和组织授权。设备码仅在该页面输入。'),
          code && t('一次性设备码') + ' ' + code].filter(Boolean).join(' · ');
        if (prompt !== detail) flow.ask('等待钉钉授权', detail, [open, check]);
        prompt = detail;
      } else if (prompt !== row.state) {
        prompt = row.state;
        flow.busy(row.state === 'preparing' ? '正在准备官方运行环境，首次可能需要几分钟…' : '正在连接钉钉…', true);
      }
      watch(version);
    }
    async function request(action) {
      if (!live(epoch)) return;
      const version = ++epoch;
      clearTimeout(timer);
      if (action !== 'status') {
        prompt = undefined;
        flow.busy(action === 'refresh' ? '正在检查连接…' : '正在连接钉钉…', true);
      }
      try {
        if (action === 'openAuth') {
          autoOpen = false;
          await invoke('openAuth');
          if (!live(version)) return;
        }
        let row = await invoke(action === 'refresh' ? 'refresh' : 'status');
        if (!live(version)) return;
        if (action === 'connect' && !row.installed && ['needs_setup', 'disconnected'].includes(row.state) && !row.recoveryRequired) {
          flow.busy('正在准备官方运行环境，首次可能需要几分钟…', true);
          row = await invoke('prepare');
          if (!live(version)) return;
        }
        if (action === 'connect' && row.installed && !row.connected && !row.recoveryRequired &&
            ['needs_auth', 'disconnected'].includes(row.state)) {
          challenge = undefined;
          row = await invoke('connect');
          started = autoOpen = pending(row.state);
          if (!live(version)) return cancelOwnJob();
        }
        if (row.recoveryRequired) throw Error();
        if (pending(row.state) || row.state === 'preparing') return waiting(row, version);
        const attempted = started;
        started = autoOpen = false;
        challenge = undefined;
        if (row.state === 'connected' && row.connected === true && !row.disconnected) {
          createdHere = false;
          void global.SoduWorkPlatformDirectory?.load({force:true}).catch(() => {});
          flow.finish('钉钉账号已连接', '仅用于当前 SoduWork 账号');
          global.dispatchEvent?.(new global.CustomEvent('soduwork:plugins-changed'));
          return;
        }
        if (!['needs_auth', 'needs_setup', 'disconnected'].includes(row.state)) throw Error();
        flow.ask(attempted ? '钉钉尚未确认本机登录。请完成网页中的组织授权，再点检查连接。' : '连接钉钉账号',
          '将为当前账号准备钉钉官方运行环境并打开官方授权页。', attempted ? [check, connect] : [connect]);
      } catch {
        if (!live(version)) return;
        autoOpen = false;
        flow.ask('钉钉授权未完成，请检查连接后重试', '', [check]);
      }
    }
    return request('refresh');
  }
  global.SoduWorkPlatformChat = Object.freeze({ start });
})(window);
