/* A connector draft lives only for one conversation intent and account. */
(function (global) {
  'use strict';

  const messages = {
    stale: '账号或连接草稿已变化，请重新开始连接',
    catalog: '暂时无法读取连接器目录，请稍后重试',
    invalid: '无法确认连接目标或权限，请重新生成无凭据配置',
    fields: '请核对所需的连接字段，再重新测试',
    credentials: '请通过安全文件提供凭据，或使用官方账号授权',
    oauth: '授权未完成，请重新授权或使用安全文件',
    timeout: '等待授权超时，请重新授权',
    offline: '执行机不在线，请启动对应客户端或云端电脑',
    needs_auth: '授权已失效或权限不足，请重新连接平台账号',
    preflight: '配置预检未通过，请核对目标和授权范围',
    probe: '连接暂时无法验证，请检查配置、网络及执行机',
    untested: '没有收到数据库实测结果，暂不能启用。请检查执行机版本后重试。',
    dbAuth: '数据库认证失败或没有探测权限，请核对账号、凭据和访问权限。',
    dbProbe: '数据库实测失败，请核对地址、端口、数据库名和 TLS 设置。',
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
  const supported = new Set(['google-drive', 'onedrive', 'outlook', 'sharepoint', 'microsoft-teams']);
  const databases = new Set(['mysql', 'postgres', 'sqlite', 'mongodb', 'redis', 'clickhouse', 'elasticsearch']);
  const sameList = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  const allowed = (spec, key) => (!spec.enabledTools?.length || spec.enabledTools.includes(key)) && !spec.disabledTools?.includes(key);
  const insertScope = /_INSERT_(?:TABLES|COLLECTIONS|PREFIXES)$/;
  const text = value => typeof value === 'string' ? value.trim() : '';
  const sameName = (a, b) => text(a).toLowerCase() === text(b).toLowerCase();
  const allRows = catalog => [...(catalog.personal || []), ...(catalog.company || [])];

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

  function fieldList(source, writes, token, remote) {
    const keys = new Set();
    const fields = [];
    for (const field of source) {
      const key = field.key;
      if (!/^[A-Za-z_][\w-]{0,63}$/.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key) ||
          keys.has(key)) fail('invalid');
      keys.add(key);
      if (!remote && (key === 'ALLOW_WRITES' || !writes && insertScope.test(key))) continue;
      const secret = field.secret !== false || /(?:_PEM|_PRIVATE_KEY|_ACCESS_KEY(?:_ID)?|_SECRET_ID|_TOKEN|_PASSWORD|_API_KEY|^TRELLO_KEY)$/.test(key);
      const boolean = field.type === 'boolean';
      fields.push(Object.freeze({
        key, label: text(field.label) || key, secret, type: boolean ? 'boolean' : 'text',
        required: field.required === true || insertScope.test(key) || key === token,
        default: secret ? '' : text(field.default) || (boolean ? 'false' : ''),
        example: secret ? '' : text(field.example),
        ...(field.pattern ? { pattern: field.pattern } : {}),
      }));
    }
    return Object.freeze(fields);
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

  function fieldValue(field, input, skip) {
    if (skip) {
      if (input) fail('fields', field.key);
      return '';
    }
    const key = field.key;
    let value = typeof input === 'boolean' && field.type === 'boolean' ? String(input) : text(input);
    if (value && field.secret)
      value = global.SoduWorkConnectorConfig?.credentialPaste(key, value) || value;
    if (!value) value = field.default;
    if (field.required && !value) fail(field.secret ? 'credentials' : 'fields', key);
    if (value.length > 16384 || /[\x00-\x1f\x7f]/.test(value) ||
        field.type === 'boolean' && !['true', 'false'].includes(value) ||
        value && field.pattern && !new RegExp(field.pattern).test(value) ||
        value && /_PORT$/.test(key) && (!/^\d+$/.test(value) || +value < 1 || +value > 65535))
      fail('fields', key);
    if (!field.secret && global.CreationCredentials?.contains(value)) fail('credentials', key);
    return value;
  }

  // Keep only a digest of the tested request between user interactions.
  async function fingerprint(spec) {
    const bytes = new TextEncoder().encode(JSON.stringify(spec));
    try { return Array.from(new Uint8Array(await global.crypto.subtle.digest('SHA-256', bytes))).join('.'); }
    finally { bytes.fill(0); }
  }

  async function prepare({ templateKey, draft, verifyDraft, api, isCurrent, name: preferred, allowWrites = false }) {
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
    const original = draft && { ok: draft.ok, name: draft.name, text: draft.text };
    async function verify() {
      assertCurrent();
      if (!original) return;
      const fresh = await call(verifyDraft, 'stale');
      if (!fresh?.ok || fresh.text !== original.text || fresh.name !== original.name) fail('stale');
    }
    await verify();
    const row = original ? checkedDraft(original) : {};
    const wanted = row.command === 'soduwork-connector' ? 'connector-' + row.args[0] : '';
    if (original && templateKey && templateKey !== wanted) fail('invalid');
    const key = wanted || templateKey;
    const [catalog, connections] = await call(() => Promise.all([
      key ? api.capabilityCatalog() : null, api.myMcpServers(),
    ]), 'catalog');
    const template = key && catalog?.mcpTemplates?.find(item => item.key === key);
    // Only the Hub can resolve the command behind a fixed system tool.
    const system = !!(template && !original && !template.configurable && template.template?.type === 'stdio' &&
      global.SoduWorkConnectorTags?.isSystem(key));
    const provider = system ? undefined : template?.template?.args?.[0];
    const database = databases.has(provider) ? provider : null;
    if (key && !system && (!template?.configurable || template.template?.command !== 'soduwork-connector' ||
        template.template.args?.length !== 1 || key !== 'connector-' + provider ||
        !Array.isArray(template.connectionFields) || !Array.isArray(template.tools))) fail('invalid');
    const definition = row.apiDefinition;
    const remote = row.type === 'http';
    if (!template && !definition && !remote) fail('invalid');
    const name = uniqueName(preferred || original?.name || template?.name, allRows(connections));
    const id = global.crypto.randomUUID();
    const target = template?.name || definition?.baseUrl || row.url;
    const officialDocs = Object.freeze((template?.officialDocs || []).filter(link => {
      try {
        const url = new URL(link);
        return url.protocol === 'https:' && !url.username && !url.password;
      } catch { return false; }
    }));
    const approvedTarget = template?.key || (definition ? 'api:' + definition.id : row.url);
    const source = template?.connectionFields || definition?.fields ||
      Object.keys(row.headers || {}).map(key => ({ key, label: key, secret: true, required: true }));
    const available = (template?.tools || definition?.tools || []).filter(tool => allowed(row, tool.name))
      .map(tool => Object.freeze({ name: tool.name, readOnly: tool.readOnly === true }));
    const writeTools = Object.freeze(available.filter(tool => !tool.readOnly));
    const writeSwitch = !remote && source.some(field => field.key === 'ALLOW_WRITES' && field.type === 'boolean');
    const canAllowWrites = writeTools.length > 0 && writeSwitch;
    const writes = allowWrites === true && canAllowWrites;
    const tools = Object.freeze(available.filter(tool => tool.readOnly || writes));
    if (!remote && !system && !tools.length && !canAllowWrites) fail('invalid');
    const auth = definition ? selectedAuthentication(definition, tools) : { fields: source };
    const flow = auth.flow;
    const fields = fieldList(auth.fields, writes, flow?.tokenKey, remote);
    const providerId = flow ? 'api' : supported.has(provider) && !writes ? provider : null;
    let oauth = null;
    if (providerId && api.connectorOAuthProviders && api.startConnectorOAuth && global.soduWorkAPI?.openExternal) {
      const meta = await api.connectorOAuthProviders().catch(() => null);
      assertCurrent();
      const info = meta?.providers?.find(item => item.id === providerId && item.available === true);
      const tokenField = flow?.tokenKey || info?.tokenField;
      if (info && (flow || info.readOnly !== false) && fields.some(field => field.key === tokenField && field.secret)) {
        const hosts = flow ? [...new Set([new URL(flow.authorizationUrl).host, new URL(flow.tokenUrl).host])] : [];
        oauth = Object.freeze({ provider: providerId, label: flow ? hosts.join(' / ') : info.label,
          scopes: Object.freeze([...(auth.scopes || info.scopes || [])]), tokenField, redirectUri: text(info.redirectUri) });
      }
    }

    function matches(item) {
      if (!item.id || !item.enabled || Object.keys(item.keycloak || {}).length) return false;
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
        ...(list.company || []).filter(item => selected.has(item.name) && matches(item))
          .map(item => choice(item, true))];
    }
    const existing = Object.freeze(reusable(connections).map(Object.freeze));
    let binding, bindingRevision, attempt, checked;
    function compose(values, authorizing = false) {
      // An empty tool list means unrestricted to the Hub. Never send it when
      // the draft contains only writes and the user has not approved them.
      if (!remote && !system && !tools.length) fail('invalid');
      if (!values || typeof values !== 'object' || Object.keys(values).some(key => !fields.some(field => field.key === key))) fail('fields');
      const pairs = fields.map(field => [field.key, fieldValue(field, values[field.key],
        (binding || authorizing) && field.key === oauth?.tokenField)]);
      const filled = Object.fromEntries(pairs);
      if (filled.REDIS_USER && !filled.REDIS_PASSWORD || filled.REDIS_CA_PEM && filled.REDIS_TLS === 'false') fail('fields');
      if (database === 'mongodb' && Boolean(filled.MONGO_USER) !== Boolean(filled.MONGO_PASSWORD)) fail('fields', 'MONGO_USER');
      if (database === 'elasticsearch' && (filled.ES_API_KEY && (filled.ES_USERNAME || filled.ES_PASSWORD) ||
          filled.ES_PASSWORD && !filled.ES_USERNAME)) fail('fields', 'ES_USERNAME');
      if (writeSwitch) filled.ALLOW_WRITES = String(writes);
      return {
        id, name, type: remote ? 'http' : 'stdio', templateKey: remote ? '' : approvedTarget,
        url: remote ? row.url : '', command: definition ? 'soduwork-api' : '', args: [],
        ...(definition ? { apiDefinition: definition } : {}), ...(binding && !authorizing ? { oauth: binding } : {}),
        env: remote ? {} : filled, headers: remote ? filled : {}, keycloak: {},
        description: template?.description || definition?.description || '',
        startupTimeoutSeconds: row.startupTimeoutSeconds || 10, toolTimeoutSeconds: row.toolTimeoutSeconds || 60,
        enabledTools: remote ? row.enabledTools || [] : tools.map(tool => tool.name), disabledTools: row.disabledTools || [],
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
    async function authorize(values = {}) {
      return run(async () => {
        if (!oauth) fail('oauth');
        await release();
        const spec = compose(values, true);
        const revision = await fingerprint(spec);
        try {
          assertCurrent();
          const authorization = flow ? { ...spec, env: Object.fromEntries(Object.entries(spec.env).filter(([key]) =>
            [flow.clientIdKey, flow.clientSecretKey, 'ALLOW_WRITES'].includes(key))) } : undefined;
          const started = await api.startConnectorOAuth(providerId, id, authorization);
          attempt = started?.attemptId;
          assertCurrent();
          const url = new URL(started.authorizationUrl);
          const expected = flow ? new URL(flow.authorizationUrl) : null;
          const google = providerId === 'google-drive';
          const official = google ? url.host === 'accounts.google.com' && url.pathname === '/o/oauth2/v2/auth' :
            url.host === 'login.microsoftonline.com' &&
            /^\/(organizations|common|consumers|[0-9a-fA-F-]{36})\/oauth2\/v2\.0\/authorize$/.test(url.pathname);
          const local = flow && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
          if (!attempt || url.username || url.password || url.hash || !local && url.protocol !== 'https:' ||
              (flow ? url.origin !== expected.origin || url.pathname !== expected.pathname : !official)) fail('oauth');
          const params = url.searchParams;
          if ([...params.keys()].some(key => params.getAll(key).length > 1 ||
              ['client_secret', 'access_token', 'refresh_token', 'id_token'].includes(key))) fail('oauth');
          if (flow && (params.get('client_id') !== spec.env[flow.clientIdKey] ||
              params.get('redirect_uri') !== oauth.redirectUri)) fail('oauth');
          const scopes = flow || google ? oauth.scopes : ['offline_access', ...oauth.scopes];
          if ((flow || oauth.scopes.length) && !sameList((params.get('scope') || '').split(/\s+/).filter(Boolean), scopes))
            fail('oauth');
          await verify();
          if (await global.soduWorkAPI.openExternal(url.href) === false) fail('oauth');
          const deadline = Date.now() + 10 * 60 * 1000;
          while (Date.now() < deadline) {
            const result = await call(() => api.connectorOAuthStatus(attempt), 'oauth');
            if (result?.state === 'connected' && result.oauth?.provider === providerId && result.oauth.connectionId) {
              await verify();
              binding = { provider: providerId, connectionId: result.oauth.connectionId };
              bindingRevision = revision;
              return { ok: true };
            }
            if (result?.state !== 'pending') fail('oauth');
            await new Promise(resolve => setTimeout(resolve, 1500));
          }
        } catch {
          await release(); assertCurrent(); fail('oauth');
        }
        await release();
        fail('timeout');
      });
    }

    function verification(result, spec) {
      if (result?.connectionState === 'offline') fail('offline');
      if (result?.connectionState === 'needs_auth') fail(database ? 'dbAuth' : 'needs_auth');
      if (result?.ok !== true || result.connectionState === 'error' || result.missingEnabledTools?.length ||
          result.target && result.target !== approvedTarget) {
        fail(database === 'sqlite' ? 'sqlite' : database ? 'dbProbe' : 'probe');
      }
      if (!database) return { authenticationTested: result.authenticationTested === true };
      // Legacy Runners provide an identity receipt for authenticated probes
      // but cannot distinguish a successful anonymous ping from static setup.
      const verified = result.connectionState === 'verified' && result.authenticationTested === true;
      const ping = result.connectivityTested === true && result.connectionState === 'configured';
      const credentials = ['MYSQL_PASSWORD', 'PG_PASSWORD', 'REDIS_PASSWORD', 'MONGO_USER', 'CH_PASSWORD',
        'ES_API_KEY', 'ES_USERNAME'].some(key => spec.env?.[key]);
      if (!verified && (!ping || credentials || database === 'mysql' || database === 'postgres')) fail('untested');
      return { connectivityTested: true, authenticationTested: verified && database !== 'sqlite' };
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
        if (tags.length) spec.tags = global.SoduWorkConnectorTags.normalize(tags);
        const currentList = await call(() => api.myMcpServers(), 'catalog');
        if (allRows(currentList).some(item => sameName(item.name, name) && item.id !== id)) fail('duplicate');
        await verify();
        const response = await call(() => api.saveMyMcpServer(spec, null), 'save');
        const added = response?.personal?.find(item => item.id === id && item.name === name && item.enabled);
        if (response?.ok !== true || !added) fail('save');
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
        if (database) {
          const lookup = catalog => (choice.company ? catalog.company : catalog.personal).find(item => item.id === selectedId);
          const spec = lookup(list);
          if (!spec || await fingerprint(lookup(connections)) !== await fingerprint(spec)) fail('stale');
          const result = await call(() => choice.company ? api.probeCompanyMcp(selectedId) :
            api.probeMyMcpServer(spec), 'dbProbe');
          report = verification(result, spec);
        }
        await verify();
        await release();
        assertCurrent(); finished = true;
        return { ok: true, ...choice, enabled: true, available: true, ...report };
      });
    }

    return Object.freeze({ name, target, database, officialDocs, fields, existing, tools, writeTools, canAllowWrites,
      allowWrites: writes, unknownScope: remote || system, system,
      permissions: system ? Object.freeze([...(template.permissions || [])]) : undefined,
      oauth, authorize, probe, save, reuse, cancel() { cancelled = true; return release(); } });
  }

  global.SoduWorkConnectorChatService = Object.freeze({ prepare, errorMessage });
})(window);
