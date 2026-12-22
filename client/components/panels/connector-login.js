/* Trusted connector creator adapter. Untrusted documents can only suggest a resource and tool limits. */
(function (global) {
  'use strict';
  const t = text => global.SoduWorkI18n?.translateText?.(text) || text;
  const choice = (id, label, run, primary = false) => ({ id, label, run, primary });
  const join = (...parts) => parts.filter(Boolean).join(' · ');
  function address(value) {
    try {
      const url = new URL(value);
      if (url.protocol === 'https:' && !url.username && !url.password && !/[?#\\\s]/.test(value) &&
          !global.CreationCredentials.contains(value)) return url;
    } catch { /* Keep invalid form values out of error messages. */ }
  }

  function start({ flow, question, select, edit, automatic, previous }) {
    const api = global.SoduWorkAPI, owner = api.taskStorageKey('ops');
    const current = () => flow.current() && owner === api.taskStorageKey('ops');
    const { target, loginOnly } = question;
    let input = { ...question.request, issuer: question.request.issuer || '', scopes: question.request.scopes || [],
      clientId: question.request.clientId || '', website: '' };
    let preview, close;
    const closePreview = () => {
      const dispose = close;
      close = undefined;
      dispose?.();
    };
    const reconfigure = { ...edit, run: () => { closePreview(); return edit.run(); } };
    const alternative = loginOnly ? [] : [choice('static', '不使用网页登录', () => select({ mode: 'static' }))];
    function websiteHint() {
      return flow.form('原网站登录页', t('填写内容不会进入对话。'), {
        fields: [{ key: 'website', label: 'HTTPS', required: true, example: new URL(target).origin + '/login', default: input.website }],
        check(data) {
          if (address(data.website)?.origin !== new URL(target).origin)
            return { key: 'website', message: '请填写与 MCP 同站的 HTTPS 登录页。' };
        },
        submit(data) {
          input.website = data.website;
          return discover();
        },
      }, [choice('settings', '授权设置', () => settings('issuer')), ...alternative, edit]);
    }
    function inspectWebsite() {
      closePreview();
      const manual = choice('settings', '授权设置', () => settings('issuer'));
      close = global.ChatWorkbench?.openConnectorWebsite?.(input.website, issuer => {
        if (!current() || !address(issuer)) return;
        closePreview();
        flow.ask('选择登录服务', issuer, [
          choice('discover', '继续', () => { input.issuer = issuer; return discover(); }, true), manual, edit,
        ]);
      });
      if (!close) return settings('issuer', t('未识别登录服务，请填写 Issuer。'));
      return flow.ask('检查登录方式', t('预览仅识别登录来源，请勿输入账号或密码。'), [manual, reconfigure]);
    }
    const settings = (required = '', message = '') => {
      closePreview();
      const field = (key, label, example, value) => ({ key, label, example, default: value || '', required: key === required });
      const fields = [];
      fields.push(field('issuer', 'Issuer', 'https://sso.example.com/realms/staff', preview?.issuer || input.issuer),
        field('clientId', 'Client ID', '', input.clientId),
        field('scopes', 'Scopes', 'openid', input.scopes.join(' ')));
      if (!question.request.header) fields.push(field('header', '额外密钥请求头', 'X-API-Key', input.header));
      const website = [];
      if (!preview?.issuer && !input.issuer) {
        website.push(input.website && global.ChatWorkbench?.openConnectorWebsite
          ? choice('website', '预览原网站', inspectWebsite) : choice('website', '原网站登录页', websiteHint));
      }
      const hint = join(message, preview?.redirectUri && t('回调地址') + ' ' + preview.redirectUri);
      return flow.form('网页登录', hint || t('填写内容不会进入对话。'), {
        fields,
        check(data) {
          if (data.issuer && !address(data.issuer))
            return { key: 'issuer', message: '请填写不含凭据和查询参数的 HTTPS 地址。' };
          if (data.header && !/^X-[a-zA-Z0-9_-]{1,61}$/i.test(data.header))
            return { key: 'header', message: '请只填写请求头名称，用逗号分隔。' };
          if (data.clientId && !/^[\w.~-]{1,256}$/.test(data.clientId))
            return { key: 'clientId', message: '输入无效，请按要求重新填写。' };
          const missing = fields.find(item => item.required && !data[item.key]);
          if (missing) return { key: missing.key, message: '请先填写这一项。' };
        },
        submit(data) {
          input = { ...input, issuer: data.issuer, clientId: data.clientId,
            scopes: data.scopes.split(/\s+/).filter(Boolean), header: question.request.header || data.header || '' };
          return discover();
        },
      }, [...website, ...alternative, edit]);
    };
    function confirm() {
      if (!current()) return;
      const register = preview.mode === 'register';
      const title = register ? '注册公开客户端并登录' : '登录并继续';
      const hint = join(target, preview.issuer, preview.scopes.join(' '), input.header);
      const accept = () => {
        if (!current()) return;
        closePreview();
        return select({ mode: 'login', discovery: { request: input, preview } });
      };
      const login = choice('oauth', title, accept, true);
      const configure = choice('settings', '授权设置', () => settings());
      const next = input.header ? '下一步填写密钥，再在系统浏览器登录。' : '请在系统浏览器完成登录。';
      flow.ask('核对登录授权', join(hint, t(next)), [login, configure, reconfigure]);
      // Once discovery succeeds, only the trusted consent UI can continue the browser flow.
      close = global.ChatWorkbench?.openConnectorPreview?.({ target, issuer: preview.issuer, scopes: preview.scopes,
        redirect: preview.redirectUri, header: input.header, register, title, next,
        onLogin: () => flow.choose(login), onSettings: () => flow.choose(configure) });
    }
    async function discover() {
      if (!current()) return;
      flow.busy('正在核对登录服务…', true);
      try {
        preview = await api.discoverConnectorOAuth(input);
        if (!current()) return;
        if (preview.mode === 'issuer') {
          if (preview.issuers?.length) {
            if (!Array.isArray(preview.issuers) || preview.issuers.length > 8 ||
                preview.issuers.some(issuer => typeof issuer !== 'string' || !address(issuer))) throw Error();
            const choices = preview.issuers.map((issuer, index) =>
              choice('issuer-' + index, issuer, () => { input.issuer = issuer; return discover(); }));
            if (preview.issuerSource === 'saved') {
              choices.push(choice('website', '原网站登录页', websiteHint),
                choice('settings', '授权设置', () => settings('issuer')), ...alternative);
            }
            return flow.ask('选择登录服务', target, [...choices, edit]);
          }
          if (input.website) return inspectWebsite();
          if (!loginOnly) return flow.ask('这个服务如何获取凭据？', target, [
            choice('login', '网页登录', websiteHint), ...alternative, edit,
          ]);
          return websiteHint();
        }
        if (preview.mode === 'client') return settings('clientId', t('请使用已登记的客户端 ID。'));
        if (preview.mode === 'scope') {
          const scopes = preview.scopeOptions;
          if (!scopes) return settings('scopes', t('请填写服务要求的权限范围。'));
          if (!address(preview.issuer) || !Array.isArray(scopes) || !scopes.length || scopes.length > 32 ||
              scopes.some(s => typeof s !== 'string' || !/^[\x21\x23-\x5b\x5d-\x7e]{1,256}$/.test(s))) throw Error();
          const manual = () => settings('scopes', join(t('只填写所需权限，多项用空格分隔。'), scopes.join(' ')));
          if (scopes.length > 8) return manual();
          const choices = scopes.map((scope, index) => choice('scope-' + index, scope, () => {
            input = { ...input, issuer: preview.issuer, scopes: [scope] };
            return discover();
          }));
          return flow.ask('选择本次需要的权限', join(target, preview.issuer),
            [...choices, choice('settings', '填写多项权限', manual), edit]);
        }
        if (!['register', 'registered', 'metadata'].includes(preview.mode) || preview.resource !== target ||
            !address(preview.issuer) || !Array.isArray(preview.scopes)) throw Error();
        return confirm();
      } catch (error) {
        if (!current()) return;
        const retry = choice('retry', '重试', discover);
        if (error?.code === 'CONNECTOR_PRIVATE_ENDPOINT') {
          return flow.ask('内网连接尚未获准', t('请先在 Hub 中批准 MCP 地址及其登录服务，再重试。'), [retry, edit]);
        }
        flow.ask('无法安全验证登录服务', target,
          [retry, choice('settings', '授权设置', () => settings()), ...alternative, edit]);
      }
    }
    flow.onDispose(closePreview);
    if (previous) {
      ({ request: input, preview } = previous);
      return settings('', t('请核对登录服务、客户端 ID 和回调地址。'));
    }
    if (automatic) return discover();
    return flow.ask('检查登录方式', target, [
      choice('discover', '继续', discover, true), ...alternative, edit,
    ]);
  }
  global.SoduWorkConnectorLogin = Object.freeze({ start });
})(window);
