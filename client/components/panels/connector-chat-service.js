/* A connector draft lives only for one conversation intent and account. */
(function (global) {
  'use strict';

  const messages = {
    stale: '账号或连接草稿已变化，请重新开始连接',
    catalog: '暂时无法读取连接器目录，请稍后重试',
    invalid: '无法确认连接目标或权限，请重新生成无凭据配置',
    fields: '请核对所需的连接字段，再重新测试',
    credentials: '请在配置卡片中填写凭据，或使用官方账号授权',
    oauth: '授权未完成，请重新授权或填写凭据',
    managed: '企业授权未完成，请重试或联系管理员。',
    registration: '自动注册未完成，请使用已登记的客户端 ID。',
    review: '未能核实只读工具，请检查授权范围和服务配置。',
    new_connection: '原连接无法续期，请新增独立连接。',
    account_changed: '请登录原账号和工作区，其他账号请新增连接',
    driveProbe: '无法验证 Google Drive 账号，请检查执行机版本和授权后重试。',
    timeout: '等待授权超时，请重新授权',
    offline: '执行机不在线，请启动对应客户端或云端电脑',
    needs_auth: '授权已失效或权限不足，请重新连接平台账号',
    preflight: '配置预检未通过，请核对目标和授权范围',
    readTools: '请在连接器编辑器的高级设置中指定允许调用的只读工具',
    probe: '连接暂时无法验证，请检查配置、网络及执行机',
    untested: '没有收到数据库实测结果，暂不能启用。请检查执行机版本后重试。',
    dbAuth: '数据库认证失败或没有探测权限，请核对账号、凭据和访问权限。',
    dbProbe: '数据库实测失败，请核对地址、端口、数据库名和 TLS 设置。',
    dbTable: '未能验证目标表，请检查连接、表名和读取权限。',
    sqlite: '无法只读打开 SQLite 数据库，请核对执行机上的文件路径、格式和读取权限。',
    changed: '连接配置已变化，请重新测试后再保存',
    duplicate: '已有同名连接，请重新选择连接或更换名称',
    busy: '正在处理连接，请稍候',
    save: '未能确认保存结果，请刷新连接列表后重试',
  };
  const safeErrors = new WeakMap();
  function fail(code, field) {
    const error = Object.assign(Error(messages[code]), { code, ...(field ? { field } : {}) });
    safeErrors.set(error, messages[code]);
    throw error;
  }
  const errorMessage = error => safeErrors.get(error) || '';
  const sameList = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  const allowed = (spec, key) => (!spec.enabledTools?.length || spec.enabledTools.includes(key)) && !spec.disabledTools?.includes(key);
  const changeScope = /^(DATA|SCHEMA)_WRITE_SCOPE$/;
  const insertScope = /_INSERT_(?:TABLES|COLLECTIONS|PREFIXES)$/;
  const text = value => typeof value === 'string' ? value.trim() : '';
  const sameName = (a, b) => text(a).toLowerCase() === text(b).toLowerCase();
  const allRows = catalog => [...(catalog.personal || []), ...(catalog.company || [])];
  const managedId = id => global.SoduWorkConnectorTags?.isManaged?.(id) === true;

  function checkManagedCallback(value, api, source) {
    if (source === 'local') {
      if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}\/(?:[a-f0-9]{64})?$/.test(value) ||
          Number(new URL(value).port) < 1024) fail('managed');
      return;
    }
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) fail('managed');
    if (url.protocol === 'https:') return;
    // Source development uses HTTP only for the active loopback Hub's exact callback.
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        url.origin !== api.hubBase?.() || !/^\/api\/v1\/mcp-servers\/oauth\/callback(?:\/[a-f0-9]{64})?$/.test(url.pathname) ||
        value !== url.origin + url.pathname) fail('managed');
  }

  // Resolve all trusted endpoints from the current Hub, never from a generated draft.
  function managedInfo(catalog, key, api) {
    const items = catalog?.providers?.filter(item => item.id === key) || [];
    const info = items[0];
    if (items.length !== 1 || !info.managed || info.available !== true ||
        !['mcpHttp', 'httpsApi'].includes(info.transport) ||
        !['authorizationCodePkce', 'personalKey', 'clientCredentials', 'organizationKey'].includes(info.flow) ||
        info.actor !== (['clientCredentials', 'organizationKey'].includes(info.flow) ? 'service' : 'user') ||
        !text(info.label) || !text(info.environment) ||
        !/^[a-f0-9]{64}$/.test(info.revision) || !Array.isArray(info.tools) || !info.tools.length ||
        info.tools.some(name => !text(name) || name.includes('*')) || new Set(info.tools).size !== info.tools.length ||
        !Array.isArray(info.scopes) || info.scopes.some(scope => !text(scope))) fail('managed');
    const login = info.flow === 'authorizationCodePkce';
    try {
      if (login) checkManagedCallback(info.redirectUri, api, info.source);
      for (const value of [info.url, ...(login ? [info.authorizationUrl] : [])]) {
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) fail('managed');
      }
    } catch { fail('managed'); }
    if (login && (!text(info.clientId) || info.resource !== info.url || !global.soduWorkAPI?.openExternal)) fail('managed');
    return Object.freeze({ ...info, tools: Object.freeze([...info.tools]), scopes: Object.freeze([...info.scopes]) });
  }

  function validateManagedLogin(url, info, attempt, api) {
    checkManagedCallback(info.redirectUri, api);
    const expected = new URL(info.authorizationUrl);
    const params = url.searchParams;
    const allowed = ['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'code_challenge',
      'code_challenge_method', 'resource', 'nonce'];
    if (url.protocol !== 'https:' || url.username || url.password || url.hash ||
        url.origin !== expected.origin || url.pathname !== expected.pathname ||
        [...params.keys()].some(k => !allowed.includes(k) || params.getAll(k).length !== 1) ||
        params.get('response_type') !== 'code' || params.get('client_id') !== info.clientId ||
        params.get('redirect_uri') !== info.redirectUri || (params.get('resource') || '') !== (info.resource || '') ||
        !params.get('state')?.startsWith(attempt + '.') || params.get('code_challenge_method') !== 'S256' ||
        !/^[a-zA-Z0-9_-]{43}$/.test(params.get('code_challenge')) ||
        !sameList((params.get('scope') || '').split(/\s+/).filter(Boolean), info.scopes)) fail('managed');
  }

  // A Studio document can describe a requirement, never a provider. Resolve
  // locally against the current account's directory without probing the draft.
  function studioRoute(catalog, row, hint, selection, api) {
    if (!Array.isArray(catalog?.providers)) fail('catalog');
    const headers = Object.keys(row.headers || {}).map(key => key.toLowerCase());
    const ambiguous = hint === 'ask' || !hint && headers.includes('authorization');
    const mode = ambiguous ? selection?.mode : hint;
    const target = row.url;
    const entries = catalog.providers.filter(info => {
      if (!info?.managed || info.personal || info.transport !== 'mcpHttp') return false;
      // Studio serializes URLs with the browser. Keep the original Hub value
      // for resource pinning, including its spelling of the authority.
      try { return new URL(info.url).href === target; } catch { return false; }
    });
    // During discovery outages an ambiguous request must not silently switch to a static key.
    const unavailable = entries.some(info => info.available === false && (!selection?.id || selection.id === info.id));
    const candidates = entries.filter(info => {
      if (!managedId(info.id) || info.available !== true) return false;
      const login = info.flow === 'authorizationCodePkce';
      if (unavailable && !mode && !login) return false;
      if (mode === 'login' && !login || mode === 'static' && !['personalKey', 'organizationKey'].includes(info.flow)) return false;
      if (!Array.isArray(info.credentialHeaders)) return false;
      const names = info.credentialHeaders.map(key => text(key).toLowerCase());
      // A managed connection always receives the full published read list.
      return headers.every(key => names.includes(key)) &&
        Array.isArray(info.tools) && info.tools.every(name => allowed(row, name));
    }).map(info => managedInfo(catalog, info.id, api));
    if (unavailable && (!candidates.length || selection?.id)) return { question: { kind: 'unavailable' } };
    if (selection?.id) {
      const chosen = candidates.find(info => info.id === selection.id && info.revision === selection.revision);
      if (!chosen) fail('stale');
      return { managed: chosen };
    }
    if (candidates.length === 1) return { managed: candidates[0] };
    if (candidates.length > 1) {
      const bindings = candidates.map(({ id, revision, label, actor, environment }) => ({ id, revision, label, actor, environment }));
      return { question: { kind: 'binding', target, bindings } };
    }
    if (catalog.selfService === true && !entries.length && api.discoverConnectorOAuth &&
        (mode === 'login' || !mode && !headers.length && selection?.mode !== 'static')) {
      const extra = Object.keys(row.headers || {}).filter(key => key.toLowerCase() !== 'authorization');
      if (extra.length > 1 || extra.some(key => !/^x-/i.test(key))) return { question: { kind: 'policy', target } };
      return { question: { kind: 'discover', target, loginOnly: mode === 'login',
        request: { url: target, header: extra[0] || '', enabledTools: row.enabledTools || [], disabledTools: row.disabledTools || [] } } };
    }
    if (mode === 'login') return { question: { kind: 'login', target } };
    if (entries.length) return { question: { kind: 'policy', target } };
    if (ambiguous && !mode) return { question: { kind: 'method', target } };
    return {};
  }

  function uniqueName(base, rows) {
    base = text(base).slice(0, 60);
    if (!base || /[\x00-\x1f\x7f]/.test(base) || global.CreationCredentials?.contains(base)) fail('invalid');
    let name = base;
    for (let count = 2; rows.some(row => sameName(row.name, name)); count++) {
      const suffix = ' (' + count + ')';
      name = base.slice(0, 60 - suffix.length).trimEnd() + suffix;
    }
    return name;
  }

  function checkedDraft(draft) {
    if (!draft?.ok || !draft.name || typeof draft.text !== 'string') fail('invalid');
    try {
      global.SoduWorkPluginMcpGate.cleanTemplate(draft.text, draft.name);
      const row = JSON.parse(draft.text).mcpServers[draft.name];
      if (row.enabled !== false || Object.values(row.env || {}).some(Boolean) ||
          Object.values(row.headers || {}).some(Boolean)) fail('invalid');
      if (row.type === 'http' && !row.command && !new URL(row.url).search) return row;
      if (row.type === 'stdio' && !row.url) {
        if (row.command === 'soduwork-connector' && row.args?.length === 1) return row;
        if (row.command === 'soduwork-api' && /^[a-f0-9]{64}$/.test(row.apiDefinition?.id)) return row;
      }
    } catch { /* Do not forward parser errors for authored files. */ }
    fail('invalid');
  }

  function fieldList(source, writes, token, remote, setup) {
    const privateKeys = new Set([setup.auth?.password, setup.auth?.apiKey, setup.tls?.ca]);
    const keys = new Set();
    const fields = [];
    for (const field of source) {
      const key = field.key;
      if (typeof key !== 'string' || !/^[A-Za-z_][\w-]{0,63}$/.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key) ||
          keys.has(key)) fail('invalid');
      keys.add(key);
      if (!remote && (key === 'ALLOW_WRITES' || !writes && (insertScope.test(key) || changeScope.test(key)))) continue;
      const secret = privateKeys.has(key) || field.secret !== false || /(?:_PEM|_PRIVATE_KEY|_ACCESS_KEY(?:_ID)?|_SECRET_ID|_TOKEN|_PASSWORD|_API_KEY|^TRELLO_KEY)$/.test(key);
      const boolean = field.type === 'boolean' || field.pattern === '^(true|false)$';
      fields.push(Object.freeze({
        key, label: (text(field.label) || key).replace(/[ \t]*（可选(?:，[^）]*)?）$/, ''), secret, type: boolean ? 'boolean' : 'text',
        required: field.required === true || key === token ||
          insertScope.test(key) && !source.some(field => changeScope.test(field.key)),
        default: secret ? '' : text(field.default) || (boolean ? 'false' : ''),
        example: secret ? '' : text(field.example),
        ...(field.pattern ? { pattern: field.pattern } : {}),
      }));
    }
    return Object.freeze(fields);
  }

  // Use the same declared roles for credential collection and the final probe.
  // A local prefill cannot change the authentication mode or the declared secret fields.
  function credentialFields(setup, fields, values, enabled) {
    const { tls, auth = {} } = setup;
    const user = setup.user && values[setup.user];
    const passwordRequired = auth.mode === 'required' || user && ['paired', 'acl'].includes(auth.mode);
    return fields.filter(item => {
      if (!item.secret || item.key === tls?.ca && enabled === false) return false;
      if (auth.mode === 'alternative' && user && item.key === auth.apiKey) return false;
      if (['paired', 'alternative'].includes(auth.mode) && !user && item.key === auth.password) return false;
      return true;
    }).map(item => item.key === auth.password && passwordRequired ? { ...item, required: true } : item);
  }

  function validateSetup(setup, env) {
    const { tls, auth } = setup;
    if (tls) {
      if (tls.local && env[tls.local] === 'false') delete env[tls.local];
      const plaintext = tls.mode === 'disable' ? env[tls.key] === 'true' :
        tls.mode === 'enable' ? env[tls.key] === 'false' : /^http:\/\//.test(env[tls.key]);
      if (plaintext && (tls.local && env[tls.local] || tls.ca && env[tls.ca])) fail('fields');
    }
    if (!auth) return;
    const user = setup.user && env[setup.user];
    const password = auth.password && env[auth.password];
    if (auth.mode === 'required' && !password) fail('credentials', auth.password);
    if (auth.mode === 'acl' && user && !password ||
        auth.mode === 'paired' && Boolean(user) !== Boolean(password) ||
        auth.mode === 'alternative' && (env[auth.apiKey] && (user || password) || password && !user)) fail('fields', setup.user);
  }

  // Public API operations may share a definition with a privileged write
  // operation. Request credentials only for the tools in the user's selection.
  function selectedAuthentication(definition, tools) {
    const included = new Set(tools.map(tool => tool.name));
    const operations = definition.tools.filter(tool => included.has(tool.name));
    const schemes = Object.entries(definition.securitySchemes);
    const selected = schemes.filter(([key]) => operations.some(tool => Object.hasOwn(tool.security || {}, key)));
    const keys = new Set();
    for (const [, scheme] of selected) {
      for (const key of ['key', 'usernameKey', 'passwordKey', 'clientIdKey', 'clientSecretKey', 'tokenKey']) {
        if (key === 'clientSecretKey' && scheme.tokenAuth === 'none') continue;
        if (scheme[key]) keys.add(scheme[key]);
      }
    }
    const authorizations = schemes.filter(([, scheme]) => scheme.flow === 'authorizationCode');
    const flow = authorizations.length === 1 && selected.includes(authorizations[0]) ? authorizations[0][1] : null;
    const scopes = flow ? [...new Set(operations.flatMap(tool => tool.security?.[authorizations[0][0]] || []))].sort() : [];
    return { flow, scopes, fields: definition.fields.filter(field => keys.has(field.key)) };
  }

  function fieldValue(field, input, skip, setup) {
    if (skip) {
      if (input) fail('fields', field.key);
      return '';
    }
    const key = field.key;
    let value = typeof input === 'boolean' && field.type === 'boolean' ? String(input) :
      field.secret && typeof input === 'string' ? input : text(input);
    if (value && field.secret) {
      value = global.SoduWorkConnectorConfig?.credentialPaste(key, value) || value;
      // Passwords are opaque. Do not silently alter a pasted token or header either.
      const password = key === setup?.auth?.password || /(?:^|_)PASSWORD$/i.test(key);
      if (!password && value !== value.trim()) fail('fields', key);
    }
    if (!value) value = field.default;
    if (field.required && !value) fail(field.secret ? 'credentials' : 'fields', key);
    if (value.length > 16384 || /[\x00-\x1f\x7f]/.test(value) ||
        field.type === 'boolean' && !['true', 'false'].includes(value) ||
        value && field.pattern && !new RegExp(field.pattern).test(value) ||
        key === setup?.host && /[\\/@?#\s]/.test(value) ||
        value && (key === setup?.port || /_PORT$/.test(key)) && (!/^\d+$/.test(value) || +value < 1 || +value > 65535))
      fail('fields', key);
    if (value && key === setup?.tls?.key && setup.tls.mode === 'scheme' &&
        !global.SoduWorkConnectorConfig.endpointAllowed(setup, value, field)) fail('fields', key);
    if (!field.secret && global.CreationCredentials?.contains(value)) fail('credentials', key);
    return value;
  }

  // Keep only a digest of the tested request between user interactions.
  async function fingerprint(spec) {
    const bytes = new TextEncoder().encode(JSON.stringify(spec));
    try { return Array.from(new Uint8Array(await global.crypto.subtle.digest('SHA-256', bytes))).join('.'); }
    finally { bytes.fill(0); }
  }

  async function prepare({ templateKey, draft, verifyDraft, api, isCurrent, name: preferred, allowWrites = false,
    studio = false, selection,
    reconnectId, renewalChecked = false }) {
    const owner = api.taskStorageKey('ops');
    let cancelled = false, finished = false, busy = false;
    const current = () => !cancelled && !finished && owner === api.taskStorageKey('ops') && (!isCurrent || isCurrent());
    const assertCurrent = () => { if (!current()) fail('stale'); };
    async function call(operation, errorCode) {
      assertCurrent();
      let result;
      try { result = await operation(); }
      catch { assertCurrent(); fail(errorCode); }
      assertCurrent();
      return result;
    }
    const original = draft && { ok: draft.ok, name: draft.name, text: draft.text, authHint: draft.authHint };
    async function verify() {
      assertCurrent();
      if (!original) return;
      const fresh = await call(verifyDraft, 'stale');
      if (!fresh?.ok || fresh.text !== original.text || fresh.name !== original.name ||
          fresh.authHint !== original.authHint) fail('stale');
    }
    await verify();
    let row = original ? checkedDraft(original) : {};
    const wanted = row.command === 'soduwork-connector' ? 'connector-' + row.args[0] : '';
    if (original && templateKey && templateKey !== wanted) fail('invalid');
    let key = wanted || templateKey;
    const routeHttp = original && row.type === 'http' && (studio || original.authHint !== undefined);
    if (routeHttp && (key || allowWrites || preferred || reconnectId ||
        ![undefined, 'static', 'login', 'ask'].includes(original.authHint))) fail('invalid');
    const [catalog, connections] = await call(() => Promise.all([
      routeHttp || managedId(key) ? api.connectorOAuthProviders() : key ? api.capabilityCatalog() : null, api.myMcpServers(),
    ]), 'catalog');
    if (managedId(key) && catalog?.providers?.some(info => info?.id === key && info.managed && info.available === false))
      return { question: { kind: 'unavailable' } };
    let managed = managedId(key) ? managedInfo(catalog, key, api) : null;
    let personal, discoveredTools = [];
    const newId = global.crypto.randomUUID();
    if (managed?.personal && !reconnectId && !selection?.discovery) {
      return { question: { kind: 'discover', loginOnly: true, target: managed.url,
        request: { url: managed.url, header: managed.credentialHeaders.find(name => name !== 'Authorization') || '',
          // Let the Hub match the saved public client against today's discovery document.
          issuer: managed.issuer, clientId: '', scopes: [],
          enabledTools: managed.tools, disabledTools: [] } } };
    }
    if (selection?.discovery) {
      const route = routeHttp ? studioRoute(catalog, row, original.authHint, selection, api) : null;
      const { preview, request } = selection.discovery;
      if (catalog?.selfService !== true || (routeHttp ? route?.question?.kind !== 'discover' : !managed?.personal) ||
          (routeHttp ? row.url : managed.url) !== request.url || preview.resource !== request.url ||
          !['registered', 'register', 'metadata'].includes(preview.mode) || !/^[a-f0-9]{64}$/.test(preview.revision) ||
          !Array.isArray(preview.scopes) || !preview.scopes.every(s => text(s)) ||
          preview.mode !== 'register' && !text(preview.clientId) || !global.soduWorkAPI?.openExternal) fail('stale');
      const limit = routeHttp ? row : { enabledTools: managed.tools };
      if (!sameList(limit.enabledTools || [], request.enabledTools) || !sameList(limit.disabledTools || [], request.disabledTools) ||
          route && route.question.request.header && route.question.request.header !== request.header) fail('stale');
      checkManagedCallback(preview.redirectUri, api, preview.source);
      const endpoint = new URL(preview.authorizationUrl);
      if (endpoint.protocol !== 'https:' || endpoint.origin !== new URL(preview.issuer).origin ||
          endpoint.search || endpoint.hash || endpoint.password || endpoint.username) fail('managed');
      key = 'managed:self-' + newId.replaceAll('-', '').toLowerCase();
      personal = { request, preview };
      managed = Object.freeze({ ...preview, id: key, actor: 'user', tools: [], label: managed?.label || original?.name || 'MCP',
        url: request.url, environment: 'OAuth', flow: 'authorizationCodePkce' });
    }
    if (routeHttp && !personal) {
      const route = studioRoute(catalog, row, original.authHint, selection, api);
      if (route.question) return { question: route.question };
      managed = route.managed;
      key = managed?.id;
    }
    if (managed) {
      if (original && !routeHttp || allowWrites || preferred) fail('invalid');
      row = { type: 'http', url: managed.url, enabledTools: managed.tools };
    }
    const template = !managed && key && catalog?.mcpTemplates?.find(item => item.key === key);
    // Only the Hub can resolve the command behind a fixed system tool.
    const system = !!(template && !original && !template.configurable && template.template?.type === 'stdio' &&
      global.SoduWorkConnectorTags?.isSystem(key));
    const provider = managed?.id || (system ? undefined : template?.template?.args?.[0]);
    if (key && !managed && !system && (!template?.configurable || template.apiDefinition || template.template?.command !== 'soduwork-connector' ||
        template.template.args?.length !== 1 || key !== 'connector-' + provider ||
        !Array.isArray(template.connectionFields) || !Array.isArray(template.tools))) fail('invalid');
    // Only the current Hub may declare field roles. Authored drafts never supply setup policy.
    const setup = template && !system ? global.SoduWorkConnectorConfig.setup(template) : {};
    if (!setup || template?.setup !== undefined && !setup.kind) fail('invalid');
    Object.freeze(setup.auth);
    Object.freeze(setup.tls);
    Object.freeze(setup.schemes);
    Object.freeze(setup);
    const database = setup.kind === 'database' ? provider : null;
    const databaseInput = database && setup.parser ? global.SoduWorkDatabaseInput?.catalog(catalog.mcpTemplates) : undefined;
    // A reconnect can only replace a personal OAuth reference. Preserve
    // the original tool filters, tags and settings for the conditional update.
    const login = global.SoduWorkConnectorConfig.accountLogin(provider);
    const pinned = login?.pinned === true;
    let reconnect, independentTags;
    if (reconnectId !== undefined) {
      const found = (connections.personal || []).filter(item => item.id === reconnectId);
      const prior = found[0];
      if (managed) {
        if (!reconnectId || found.length !== 1 || !prior.enabled || prior.templateKey !== key ||
            prior.oauth?.provider !== key || !prior.oauth.connectionId || !prior.approved ||
            prior.approvedTarget !== prior.url || prior.type !== 'http') fail('stale');
        // Directory launches have no preceding host probe. Only a Hub receipt
        // can direct a renewal to a new connection instead of the original ID.
        if (!renewalChecked) {
          const status = await call(() => api.probeMyMcpServer(prior), 'probe');
          if (status?.connectionState === 'offline') fail('offline');
          if (status?.connectionState !== 'needs_auth' && (status?.ok !== true ||
              !['configured', 'verified'].includes(status.connectionState))) fail('probe');
          if (status.requiresNewConnection === true || prior.requiresNewConnection === true)
            independentTags = Object.freeze(global.SoduWorkConnectorTags.safe(prior.tags));
        }
        if (!independentTags && !matches(prior)) fail('stale');
      } else if (!pinned || original || allowWrites || preferred || !reconnectId || found.length !== 1 ||
          prior.templateKey !== key || !prior.enabled || prior.canEdit === false || prior.type !== 'stdio' ||
          prior.command !== 'soduwork-connector' || prior.args?.length !== 1 || prior.args[0] !== provider ||
          prior.oauth?.provider !== provider || !prior.oauth.connectionId || prior.env?.ALLOW_WRITES === 'true' ||
          prior.apiDefinition || !prior.approved || prior.approvedTarget !== key) fail('stale');
      if (!independentTags) {
        reconnect = JSON.parse(JSON.stringify(prior));
        row = reconnect;
      }
    }
    const definition = row.apiDefinition;
    const remote = row.type === 'http';
    if (!template && !definition && !remote) fail('invalid');
    const name = reconnect ? reconnect.name : uniqueName(managed?.label || preferred || original?.name || template?.name, allRows(connections));
    const id = reconnect ? reconnect.id : newId;
    const target = template?.name || definition?.baseUrl || row.url;
    const officialDocs = Object.freeze((template?.officialDocs || []).filter(link => {
      try {
        const url = new URL(link);
        return url.protocol === 'https:' && !url.username && !url.password;
      } catch { return false; }
    }));
    const approvedTarget = template?.key || (definition ? 'api:' + definition.id : row.url);
    const source = personal?.request.header ? [{ key: 'GATEWAY_KEY', label: personal.request.header, secret: true, required: true }] :
      managed?.flow === 'personalKey' ? [{ key: 'PERSONAL_API_KEY', label: 'API Key', secret: true, required: true }] :
      template?.connectionFields || definition?.fields ||
      Object.keys(row.headers || {}).map(key => ({ key, label: key, secret: true, required: true }));
    const available = (managed?.tools.map(name => ({ name, readOnly: true })) || template?.tools || definition?.tools || []).filter(tool => allowed(row, tool.name))
      .map(tool => Object.freeze({ name: tool.name, readOnly: tool.readOnly === true }));
    const writeTools = Object.freeze(available.filter(tool => !tool.readOnly));
    const writeSwitch = !remote && source.some(field => field.key === 'ALLOW_WRITES' && field.type === 'boolean');
    const canAllowWrites = writeTools.length > 0 && writeSwitch;
    const writes = allowWrites === true && canAllowWrites;
    const tools = Object.freeze(available.filter(tool => tool.readOnly || writes));
    if (!remote && !system && !tools.length && !canAllowWrites) fail('invalid');
    const auth = definition ? selectedAuthentication(definition, tools) : { fields: source };
    const flow = auth.flow;
    const fields = fieldList(auth.fields, writes, flow?.tokenKey, remote, setup);
    const fileDatabase = database && setup.auth?.mode === 'file';
    const requiresIdentity = !database && setup.auth?.mode === 'required';
    const requiresProbe = !!managed || !!database || requiresIdentity || provider === 'google-drive';
    // Validate public answers before the chat consumes them. The final probe
    // still validates the entire request, including credentials and defaults.
    function accepts(field, value) {
      if (!fields.includes(field) || field.secret) return false;
      try { fieldValue(field, value, false, setup); return true; }
      catch { return false; }
    }
    function acceptsCredential(key, value) {
      const field = fields.find(item => item.secret && item.key === key);
      if (!field) return false;
      try { fieldValue(field, value, false, setup); return true; }
      catch { return false; }
    }
    const providerId = managed?.id || (flow ? 'api' : login && !writes ? provider : null);
    let oauth = null;
    if (managed) {
      if (managed.flow === 'authorizationCodePkce') oauth = Object.freeze({ provider, label: managed.label, scopes: managed.scopes,
        ...(managed.source === 'local' ? { source: 'local' } : {}) });
    } else if (providerId && api.connectorOAuthProviders && api.startConnectorOAuth && global.soduWorkAPI?.openExternal) {
      const meta = await api.connectorOAuthProviders().catch(() => null);
      assertCurrent();
      const info = flow ? meta?.providers?.find(item => item.id === providerId) :
        global.SoduWorkConnectorConfig.loginMetadata(meta, providerId, api.hubBase?.());
      const tokenField = flow?.tokenKey || info?.tokenField;
      if (info?.available === true && !(writes && info.readOnly) && fields.some(field => field.key === tokenField && field.secret)) {
        const hosts = flow ? [...new Set([new URL(flow.authorizationUrl).host, new URL(flow.tokenUrl).host])] : [];
        oauth = Object.freeze({ provider: providerId, pinned, label: flow ? hosts.join(' / ') : info.label,
          scopes: Object.freeze([...(auth.scopes || info.scopes || [])]), tokenField, redirectUri: text(info.redirectUri),
          ...(info.source === 'local' ? { source: 'local' } : {}) });
      }
    }

    function matches(item) {
      if (!item.id || !item.enabled || Object.keys(item.keycloak || {}).length) return false;
      if (managed) return item.type === 'http' && item.templateKey === key && item.oauth?.provider === key &&
        !!item.oauth.connectionId && item.approved === true && item.approvedTarget === managed.url && item.url === managed.url &&
        !item.command && !item.args?.length && !item.apiDefinition && !Object.keys(item.env || {}).length &&
        !Object.keys(item.headers || {}).length && !item.disabledTools?.length &&
        Array.isArray(item.enabledTools) && sameList(item.enabledTools, managed.tools);
      if (managedId(item.templateKey) || managedId(item.oauth?.provider)) return false;
      if (system) return item.templateKey === key && item.type === 'stdio';
      if (remote) return item.type === 'http' && item.url === row.url &&
        sameList(Object.keys(item.headers || {}), Object.keys(row.headers || {})) &&
        sameList(item.enabledTools || [], row.enabledTools || []) && sameList(item.disabledTools || [], row.disabledTools || []);
      if (!tools.length || template && (item.templateKey !== key || item.command && item.command !== 'soduwork-connector' ||
          item.args?.length && (item.args.length !== 1 || item.args[0] !== provider))) return false;
      if (definition && (item.apiDefinition?.id !== definition.id || item.apiDefinition.baseUrl !== definition.baseUrl)) return false;
      const granted = (template?.tools || definition.tools).filter(tool => allowed(item, tool.name) &&
        (tool.readOnly || item.env?.ALLOW_WRITES === 'true')).map(tool => tool.name);
      return sameList(granted, tools.map(tool => tool.name));
    }
    function reusable(list) {
      const selected = new Set(list.enabledCompany || []);
      const choice = (item, company) => ({ id: item.id, name: item.name, company,
        ...(item.tags?.length ? { tags: global.SoduWorkConnectorTags?.safe(item.tags) || [] } : {}) });
      return [...(list.personal || []).filter(matches).map(item => choice(item, false)),
        ...(list.company || []).filter(item => !managed && selected.has(item.name) && matches(item))
          .map(item => choice(item, true))];
    }
    if (reconnect && (!managed && !oauth || !tools.length)) fail('oauth');
    const existing = Object.freeze(reconnect || independentTags ? [] : reusable(connections).map(Object.freeze));
    let binding, bindingRevision, attempt, checked;
    function compose(values, authorizing = false) {
      if (managed) {
        if (!authorizing && !binding) fail('managed');
        return {
          id, name, type: 'http', templateKey: key, url: managed.url, command: '', args: [], env: {}, headers: {},
          keycloak: {}, disabledTools: [], enabled: true, approved: true, approvedTarget,
          // A same-account renewal can change only the grant ID in the Hub's read snapshot.
          enabledTools: reconnect ? [...reconnect.enabledTools] : personal ? discoveredTools : managed.tools,
          ...(reconnect ? { tags: reconnect.tags || [], description: reconnect.description,
            startupTimeoutSeconds: reconnect.startupTimeoutSeconds, toolTimeoutSeconds: reconnect.toolTimeoutSeconds } : {}),
          ...(!authorizing ? { oauth: binding } : {}),
        };
      }
      if (reconnect) {
        if (!authorizing && !binding || Object.keys(values).length) fail('oauth');
        return authorizing ? reconnect : { ...reconnect, oauth: binding };
      }
      // An empty tool list means unrestricted to the Hub. Never send it when
      // the draft contains only writes and the user has not approved them.
      if (!remote && !system && !tools.length) fail('invalid');
      if (!values || typeof values !== 'object' || Object.keys(values).some(key => !fields.some(field => field.key === key))) fail('fields');
      const pairs = fields.map(field => [field.key, fieldValue(field, values[field.key],
        (binding || authorizing) && field.key === oauth?.tokenField, setup)]);
      const filled = Object.fromEntries(pairs);
      validateSetup(setup, filled);
      if (writeSwitch) filled.ALLOW_WRITES = String(writes);
      const scoped = database && writes && fields.some(field => changeScope.test(field.key));
      const insert = scoped && fields.some(field => insertScope.test(field.key) && filled[field.key]);
      const change = scoped && (filled.DATA_WRITE_SCOPE || filled.SCHEMA_WRITE_SCOPE ||
        insert && ['redis', 'mongodb'].includes(database));
      const selectedTools = tools.filter(tool => !scoped || tool.readOnly ||
        (tool.name === 'database_change' ? change : insert));
      if (scoped && !selectedTools.some(tool => !tool.readOnly)) fail('fields');
      return {
        id, name, type: remote ? 'http' : 'stdio', templateKey: remote ? '' : approvedTarget,
        url: remote ? row.url : '', command: definition ? 'soduwork-api' : '', args: [],
        ...(definition ? { apiDefinition: definition } : {}), ...(binding && !authorizing ? { oauth: binding } : {}),
        env: remote ? {} : filled, headers: remote ? filled : {}, keycloak: {},
        description: template?.description || definition?.description || '',
        startupTimeoutSeconds: row.startupTimeoutSeconds || 10, toolTimeoutSeconds: row.toolTimeoutSeconds || 60,
        enabledTools: remote ? row.enabledTools || [] : selectedTools.map(tool => tool.name), disabledTools: row.disabledTools || [],
        enabled: true, approved: true, approvedTarget,
      };
    }

    async function run(operation) {
      assertCurrent();
      if (busy) fail('busy');
      busy = true;
      try { await verify(); return await operation(); }
      finally { busy = false; }
    }

    async function release() {
      const previous = attempt;
      attempt = binding = bindingRevision = checked = undefined;
      if (previous && !finished && api.taskStorageKey('ops') === owner) {
        try { await api.cancelConnectorOAuth(previous); }
        catch { /* Hub expires abandoned attempts independently. */ }
      }
    }
    function validateLogin(url, spec, started) {
      if (personal?.preview.mode === 'register') {
        if (!/^[A-Za-z0-9._~-]{1,256}$/.test(started.clientId || '')) fail('managed');
        return validateManagedLogin(url, { ...managed, clientId: started.clientId }, attempt, api);
      }
      if (managed) return validateManagedLogin(url, managed, attempt, api);
      if (!flow) {
        if (!global.SoduWorkConnectorConfig.accountLoginUrl(providerId, url, oauth.redirectUri, attempt)) fail('oauth');
        return;
      }
      const expected = new URL(flow.authorizationUrl);
      const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (!attempt || url.username || url.password || url.hash || !local && url.protocol !== 'https:' ||
          url.origin !== expected.origin || url.pathname !== expected.pathname) fail('oauth');
      const params = url.searchParams;
      if ([...params.keys()].some(key => params.getAll(key).length > 1 ||
          ['client_secret', 'access_token', 'refresh_token', 'id_token'].includes(key))) fail('oauth');
      if (params.get('client_id') !== spec.env[flow.clientIdKey] || params.get('redirect_uri') !== oauth.redirectUri) fail('oauth');
      if (!sameList((params.get('scope') || '').split(/\s+/).filter(Boolean), oauth.scopes))
        fail('oauth');
    }
    async function authorize(values = {}) {
      return run(async () => {
        if (!oauth && !managed) fail('oauth');
        await release();
        const spec = compose(values, true);
        const revision = await fingerprint(spec);
        try {
          assertCurrent();
          let start;
          if (managed) {
            const data = { revision: managed.revision };
            if (managed.flow === 'personalKey') data.key = fieldValue(fields[0], values.PERSONAL_API_KEY);
            if (personal) {
              data.personal = personal.request;
              data.register = personal.preview.mode === 'register';
              if (personal.request.header) data.key = fieldValue(fields[0], values.GATEWAY_KEY);
            }
            start = api.startConnectorOAuth(providerId, id, data);
          } else {
            const authorization = flow ? { ...spec, env: Object.fromEntries(Object.entries(spec.env).filter(([key]) =>
              [flow.clientIdKey, flow.clientSecretKey, 'ALLOW_WRITES'].includes(key))) } : undefined;
            start = api.startConnectorOAuth(providerId, id, authorization);
          }
          const started = await Promise.resolve(start).catch(error => {
            if (personal?.preview.mode === 'register') fail('registration');
            throw error;
          });
          attempt = started?.attemptId;
          assertCurrent();
          if (!attempt) fail(managed ? 'managed' : 'oauth');
          if (oauth?.source === 'local') {
            if (!global.SoduWorkConnectorConfig.localLoginStarted(started)) fail('oauth');
          } else if (oauth) {
            const url = new URL(started.authorizationUrl);
            validateLogin(url, spec, started);
            await verify();
            assertCurrent();
            if (await global.soduWorkAPI.openExternal(url.href) === false) fail(managed ? 'managed' : 'oauth');
          } else if (started.authorizationUrl) fail('managed');
          const deadline = Date.now() + 10 * 60 * 1000;
          while (Date.now() < deadline) {
            const result = await call(() => api.connectorOAuthStatus(attempt), managed ? 'managed' : 'oauth');
            if (result?.state === 'account_changed') fail('account_changed');
            if (result?.state === 'expired') fail('timeout');
            if (result?.state === 'connected' && result.oauth?.provider === providerId &&
                typeof result.oauth.connectionId === 'string' && result.oauth.connectionId) {
              await verify();
              assertCurrent();
              if (oauth?.source === 'local' && !result.oauth.connectionId.startsWith('local-')) fail('oauth');
              if ((managed || pinned || oauth?.source === 'local') && (result.previousConnectionId || null) !== (reconnect?.oauth.connectionId || null))
                fail('account_changed');
              if (managed && !reconnect && connections.personal?.some(item => item.oauth?.connectionId === result.oauth.connectionId))
                fail('account_changed');
              binding = { provider: providerId, connectionId: result.oauth.connectionId };
              bindingRevision = revision;
              if (personal) {
                const reviewed = await call(() => api.reviewConnectorOAuth(binding.connectionId), 'review');
                const names = reviewed?.tools;
                if (reviewed?.provider !== providerId || !Array.isArray(names) || !names.length || names.length > 100 ||
                    new Set(names).size !== names.length || !names.every(name => typeof name === 'string' &&
                      /^[A-Za-z0-9_.-]{1,128}$/.test(name) && allowed(personal.request, name))) fail('review');
                discoveredTools = Object.freeze([...names]);
                bindingRevision = await fingerprint(compose({}, true));
                await verify();
              }
              if (managed || pinned) {
                const accountHint = typeof result.accountHint === 'string' &&
                  /^[a-zA-Z0-9]\*{3}@[a-zA-Z0-9.-]{1,253}$/.test(result.accountHint) ? result.accountHint : '';
                const matchingConnectorIds = existing.filter(item => !item.company &&
                  Array.isArray(result.matchingConnectorIds) && result.matchingConnectorIds.includes(item.id)).map(item => item.id);
                return { ok: true, accountHint, matchingConnectorIds };
              }
              return { ok: true };
            }
            if (result?.state !== 'pending' || !oauth) fail(managed ? 'managed' : 'oauth');
            await new Promise(resolve => setTimeout(resolve, 1500));
          }
        } catch (error) {
          await release(); assertCurrent();
          if (safeErrors.has(error)) throw error;
          fail(managed ? 'managed' : 'oauth');
        }
        await release();
        fail('timeout');
      });
    }

    function verification(result, spec) {
      if (result?.requiresReadTools) fail('readTools');
      if (result?.connectionState === 'offline') fail('offline');
      if (managed && result?.connectionState === 'needs_auth' && result.requiresNewConnection === true)
        fail('new_connection');
      const table = database && spec.env?.VERIFY_TABLE;
      if (table && (result?.ok !== true || result.connectionState === 'error')) fail('dbTable');
      if (result?.connectionState === 'needs_auth') fail(database ? 'dbAuth' : 'needs_auth');
      if (result?.ok !== true || result.connectionState === 'error' || result.missingEnabledTools?.length ||
          result.target && result.target !== approvedTarget) {
        fail(fileDatabase ? 'sqlite' : database ? 'dbProbe' : 'probe');
      }
      if (managed && !(result.connectionState === 'verified' && result.authenticationTested === true ||
          result.connectionState === 'configured' && result.authenticationTested === false)) fail('probe');
      const verified = result.connectionState === 'verified' && result.authenticationTested === true;
      if ((requiresIdentity || provider === 'google-drive' || pinned && spec.oauth?.provider === provider) && !verified)
        fail(provider === 'google-drive' ? 'driveProbe' : 'probe');
      if (!database) return { authenticationTested: result.authenticationTested === true };
      // Legacy Runners provide an identity receipt for authenticated probes
      // but cannot distinguish a successful anonymous ping from static setup.
      const ping = result.connectivityTested === true && result.connectionState === 'configured';
      const credentials = setup.auth?.mode === 'required' ||
        fields.some(field => field.secret && field.key !== setup.tls?.ca && spec.env?.[field.key]) ||
        (['paired', 'acl', 'alternative'].includes(setup.auth?.mode) && spec.env?.[setup.user]);
      if (!verified && (!ping || credentials)) fail('untested');
      if (table && (result.verificationScope !== 'table_read' || result.connectivityTested !== true ||
          !fileDatabase && !verified)) fail('untested');
      return { connectivityTested: true, authenticationTested: verified && !fileDatabase,
        verificationScope: table ? 'table_read' : fileDatabase ? 'file' :
          verified && result.verificationScope === 'database' ? 'database' : verified ? 'identity' : 'configuration' };
    }

    async function probe(values = {}) {
      return run(async () => {
        checked = undefined;
        const spec = compose(values);
        if (binding && bindingRevision !== await fingerprint(compose(values, true))) fail('oauth');
        const revision = await fingerprint(spec);
        const preflight = await call(() => api.preflightMyMcpServer(spec), 'preflight');
        if (preflight?.ok !== true || preflight.target && preflight.target !== approvedTarget) fail('preflight');
        await verify();
        const result = await call(() => api.probeMyMcpServer(spec), 'probe');
        const report = verification(result, spec);
        await verify();
        checked = { revision, report };
        return { ok: true, ...report };
      });
    }

    async function save(values = {}, tags = []) {
      return run(async () => {
        if (!checked) fail('changed');
        const spec = compose(values);
        if (checked.revision !== await fingerprint(spec)) fail('changed');
        // Labels are user metadata. Never send them to a provider or bind them to the OAuth request.
        if (tags.length && !reconnect) spec.tags = global.SoduWorkConnectorTags.normalize(tags);
        const currentList = await call(() => api.myMcpServers(), 'catalog');
        if (reconnect && JSON.stringify(currentList.personal?.find(item => item.id === id)) !== JSON.stringify(reconnect))
          fail('stale');
        if (allRows(currentList).some(item => sameName(item.name, name) && item.id !== id)) fail('duplicate');
        await verify();
        const response = await call(() => api.saveMyMcpServer(spec, reconnect || null), 'save');
        const added = response?.personal?.find(item => item.id === id && item.name === name && item.enabled);
        if (response?.ok !== true || !added || binding && (managed || pinned) &&
            (added.oauth?.provider !== provider || added.oauth.connectionId !== binding.connectionId)) fail('save');
        const { report } = checked;
        finished = true;
        await release();
        return { ok: true, id, name, enabled: true, ...report, available: !response.warning,
          tagsSaved: !spec.tags || JSON.stringify(added.tags) === JSON.stringify(spec.tags) };
      });
    }

    async function reuse(selectedId) {
      return run(async () => {
        const offered = existing.filter(item => item.id === selectedId);
        if (offered.length !== 1) fail('stale');
        const [choice] = offered;
        const list = await call(() => api.myMcpServers(), 'catalog');
        if (!reusable(list).some(item => item.id === selectedId && item.name === choice.name && item.company === choice.company))
          fail('stale');
        let report = { authenticationTested: false };
        const lookup = catalog => (choice.company ? catalog.company : catalog.personal).find(item => item.id === selectedId);
        const spec = lookup(list);
        if (!spec || await fingerprint(lookup(connections)) !== await fingerprint(spec)) fail('stale');
        if (requiresProbe || pinned && spec.oauth?.provider === provider) {
          const result = await call(() => choice.company ? api.probeCompanyMcp(selectedId) :
            api.probeMyMcpServer(spec), database ? 'dbProbe' : 'probe');
          report = verification(result, spec);
        }
        await verify();
        await release();
        assertCurrent(); finished = true;
        return { ok: true, ...choice, enabled: true, available: true, ...report };
      });
    }

    return Object.freeze({ name, target, database, provider, setup, databaseInput, officialDocs, fields, accepts, acceptsCredential,
      credentialFields: (values, enabled) => credentialFields(setup, fields, values, enabled),
      requiresProbe, existing, get tools() {
        return personal ? discoveredTools.map(name => ({ name, readOnly: true })) : tools;
      }, writeTools, canAllowWrites,
      allowWrites: writes, unknownScope: remote && !managed || system, system,
      managed: managed && Object.freeze({ selfService: !!personal, personal: managed.personal === true, actor: managed.actor, environment: managed.environment, flow: managed.flow, independentTags }),
      permissions: system ? Object.freeze([...(template.permissions || [])]) : undefined,
      oauth, authorize, probe, save, reuse, cancel() { cancelled = true; return release(); } });
  }

  global.SoduWorkConnectorChatService = Object.freeze({ prepare, errorMessage, managedId });
})(window);
