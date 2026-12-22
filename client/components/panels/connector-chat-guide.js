/* Only user-authored service names and host-verified artifacts can start a connection. */
(function (global) {
  'use strict';
  const t = text => global.SoduWorkI18n?.translateText?.(text) || text;
  const action = (id, label, run, aliases = [], primary = false) => ({ id, label, run, aliases, primary });
  const join = (...items) => items.filter(Boolean).join(' · ');
  const normalize = text => String(text || '').toLowerCase().replace(/[\s_-]/g, '');
  const labels = global.SoduWorkConnectorTags;
  const display = tags => labels?.format(tags) || '';
  const databaseInput = global.SoduWorkDatabaseInput;
  // Only reviewed templates may switch transport. Never rewrite an OAuth target or a custom MCP URL.
  function transport(plan, values) {
    const { setup } = plan;
    const config = global.SoduWorkConnectorConfig;
    if (!setup.tls || !config.canChangeTls(setup, values)) return;
    const { key, local, ca } = setup.tls;
    const field = plan.fields.find(item => item.key === key);
    if (!field || ![true, false].every(enabled => plan.accepts(field, config.withTls(setup, values, enabled)[key]))) return;
    return enabled => {
      const next = config.withTls(setup, values, enabled);
      if (local) delete values[local];
      Object.assign(values, next);
      if (!enabled && ca) delete values[ca];
    };
  }
  function request(text, state) {
    if (global.CreationCredentials.contains(text)) return;
    const first = String(text || '').trim().split(/[，,。！!\n#]/, 1)[0].trim();
    if (global.SoduWorkConnectorChatService?.managedId?.(state?.templateKey)) {
      if (state.assetId && first === t('重新授权当前连接'))
        return { provider: state.templateKey, reconnectId: state.assetId };
      if (first.startsWith(t('连接企业服务') + '「')) return { provider: state.templateKey, tags: labels?.suggest(text) };
    }
    if (state?.assetId && state.operation === 'create' && first === t('为当前连接添加另一个账号'))
      return { copyFrom:state.assetId, tags:labels?.suggest(text) };
    const command = first.split(/\s+(?=(?:jdbc:)?[a-z][\w.+-]{0,63}:\/\/|[\w-]{1,64}\s*[:=]|(?:主机|地址|端口|用户名|库名)\s*[：:])/i, 1)[0]
      .replace(/^(?:请|麻烦)?(?:帮我|给我|为我|我想|我要)?(?:再)?(?:连接|接入|连上|添加|新增|创建|新建|配置|设置)\s*(?:另一个|一个|个(?!人)|我的)?|^connect (?:to )?/i, '')
      .replace(/(?:连接器|账号|账户|邮箱|数据库|に接続|에 연결)$/, '').trim();
    const provider = labels?.service(command);
    const name = provider || command.replace(/^[「“‘"](.+)[」”’"]$/, '$1').trim();
    const input = databaseInput?.read(text, state?.templateKey);
    const readInput = databaseInput?.deferred(text);
    if (input) {
      // A new catalog name can accompany a familiar URI. Resolve the selected
      // template first so an incompatible protocol still requires a choice.
      const explicit = input.uri && !provider && /^[a-z][\w.+-]{0,63}$/i.test(name);
      return { name: explicit ? name : databaseInput.names[input.requested] || input.requested,
        input, readInput, ...(input.tags.length ? { tags: input.tags } : {}) };
    }
    const address = !name && readInput && first.match(/\b(?:jdbc:)?([a-z][\w.+-]{0,31}):\/\//i);
    if (address && !/^https?$/i.test(address[1])) return { name: address[1], byScheme: true, readInput };
    if (!/^[\p{L}\d][\p{L}\d .+_/-]{0,63}$/u.test(name) || global.CreationCredentials.contains(name)) return;
    const tags = labels?.suggest(text, provider);
    const hints = tags?.length ? { tags } : {};
    if (/^(钉钉|dingtalk)$/i.test(name)) return { platform: 'dingtalk', ...hints };
    if (/^(飞书|feishu)$/i.test(name)) return { platform: 'feishu', ...hints };
    if (/^(企业微信|wecom)$/i.test(name)) return { platform: 'wecom', ...hints };
    return { name: /^(?:pg|postgresql)$/i.test(name) ? 'PostgreSQL' : name, ...hints, ...(readInput ? { readInput } : {}) };
  }

  function editLabels(flow, tags, done, distinguish = false) {
    return flow.ask(distinguish ? '如何区分这个新连接？' : '编辑标签', join(display(tags),
      distinguish && t('可以填写团队、项目或环境，例如“财务，华东，生产”。'),
      t('请用逗号分隔多个标签，最多 10 个，每个最多 24 字。请勿填写敏感信息。')), [
      ...(tags.length ? [action('clear-tags', '清空标签', () => done([]))] : []),
      action('keep-tags', tags.length ? '保持不变' : '跳过', () => done(tags)),
    ], value => done(labels.parse(value)), {
      key: 'tags', placeholder: t('标签'),
      validate(value) {
        try { labels.parse(value); return ''; }
        catch { return '标签无效，请检查格式和长度。'; }
      },
    });
  }
  function distinguish(flow, existing, tags, done) {
    const shared = existing.some(item => tags.every(tag =>
      labels.safe(item.tags).some(other => other.toLowerCase() === tag.toLowerCase())));
    return shared ? editLabels(flow, tags, done, true) : done(tags);
  }

  async function platform(flow, options) {
    const key = options.platform, bridge = global.soduWorkAPI?.platformConnections;
    const qr = key !== 'dingtalk';
    const label = key === 'feishu' ? '飞书扫码' : key === 'wecom' ? '企业微信扫码' : '连接钉钉账号';
    let tags = options.tags || [];
    const open = (item, createdHere = false) => {
      // Viewing another flow's draft does not transfer cleanup ownership.
      if (!qr) return global.SoduWorkPlatformChat.start(flow, key, item?.connectionId, createdHere, item?.draftToken);
      // Closing the QR dialog without authorizing must leave a retry in chat.
      // Only a verified connection may release the creator for the next turn.
      let waiting = true;
      flow.ask('请在官方页面扫码授权。', '', [action('retry', '重试', () => {
        waiting = false;
        return bridge?.list && bridge.create ? load() : open();
      })]);
      let target = createdHere ? { ...item, createdHere } : item;
      if (options.runtime && key === 'feishu') target = { ...target, onRuntimeDispose: flow.onDispose };
      global.SoduWorkCapabilities.openPlatform(key, target, state => {
        if (!waiting || !flow.current()) return;
        waiting = false;
        flow.finish('已连接', join(t(key === 'feishu' ? '飞书' : '企业微信'), display(item?.tags)), true, state?.registrationId);
        return options.runtime === true && Boolean(state?.registrationId);
      });
    };
    if (!bridge?.list || !bridge.create) {
      if (!qr) return open();
      return flow.ask(label, '请在官方页面扫码授权。', [action('qr', label, () => open(), ['扫码'], true)]);
    }
    const retry = () => flow.ask('暂时无法核对连接目标，请重试。', '', [action('retry', '重试', load)]);
    async function create() {
      flow.busy('正在核对连接配置…');
      const row = await bridge.create(key, { tags }).catch(() => null);
      if (!flow.current()) {
        if (row?.draft && row.draftToken)
          await bridge.discard?.(key, { connectionId: row.connectionId, draftToken: row.draftToken }).catch(() => {});
        return;
      }
      if (!row?.ok || !row.connectionId || row.provider !== key) return retry();
      global.SoduWorkPlatformDirectory?.load({ force: true }).catch(() => {});
      return open(row, true);
    }
    async function load() {
      const data = await bridge.list(key).catch(() => null);
      if (!flow.current()) return;
      if (!data?.ok || !Array.isArray(data.items)) return retry();
      const existing = data.items.filter(item => item.added && item.provider === key && item.connectionId);
      if (options.reconnectId) {
        const target = existing.filter(item => item.registrationId === options.reconnectId);
        if (target.length !== 1 || target[0].disconnected) return retry();
        return flow.ask(options.title, join(target[0].account, display(target[0].tags)), [
          action('qr', label, () => open(target[0]), ['扫码'], true),
        ]);
      }
      const choose = () => flow.ask(existing.length ? '要复用已有连接，还是新增一个？' : label,
        join(t(label), display(tags), qr && t('请在官方页面扫码授权。')), [
          ...existing.map((item, index) => action('reuse-' + index,
            join(t('已有连接'), item.account || String(index + 1), display(item.tags)), () => open(item))),
          action(existing.length ? 'new' : qr ? 'qr' : 'start', existing.length ? '新增连接' : label,
            () => distinguish(flow, existing, tags, next => { tags = next; return create(); }), ['新增'], true),
          action('tags', '编辑标签', () => editLabels(flow, tags, next => { tags = next; return choose(); })),
        ]);
      return choose();
    }
    return load();
  }

  async function start(flow, { input, readInput, ...options }) {
    flow.compact?.();
    if (options.platform) return platform(flow, options);
    let tags = options.tags || [];
    let independent = options.requiresNewConnection === true;
    const api = global.SoduWorkAPI, service = global.SoduWorkConnectorChatService;
    const bridge = global.soduWorkAPI.conversationSession || global.soduWorkAPI.piSession;
    // Re-read the public endpoint and tool limits. Never copy an auth binding, key value, grant or old labels.
    async function savedTemplate() {
      const saved = (await api.myMcpServers()).personal?.find(item => item.id === options.copyFrom);
      if (service.managedId(saved?.templateKey)) return { managed: saved.templateKey };
      if (!saved || saved.builtIn || saved.canEdit === false || Object.keys(saved.keycloak || {}).length ||
          saved.id.startsWith('soduwork-feishu-')) throw Error();
      const row = { type:saved.type, enabled:false, enabledTools:saved.enabledTools, disabledTools:saved.disabledTools };
      if (saved.type === 'http') {
        row.url = saved.url;
        row.headers = Object.fromEntries(Object.keys(saved.headers || {}).map(name => [name, '']));
      } else if (saved.command === 'soduwork-api' && saved.apiDefinition) {
        row.command = saved.command;
        row.apiDefinition = saved.apiDefinition;
      } else throw Error();
      return {ok:true,name:saved.name,text:JSON.stringify({mcpServers:{[saved.name]:row}})};
    }
    // The user supplies the destination locally. Only header names enter the
    // disabled template. The normal policy and credential steps supply values.
    function endpointCard() {
      clear();
      selection = undefined;
      flow.form('MCP', t('填写内容不会进入对话。'), {
        fields: [
          { key: 'endpoint', label: 'MCP 服务地址', required: true, default: options.endpoint, example: 'https://example.com/mcp' },
          { key: 'headers', label: '凭据请求头名称', example: 'Authorization, X-API-Key' },
        ],
        check(data) {
          try {
            const url = new URL(data.endpoint);
            if (!/^https:\/\/[^/]/i.test(data.endpoint) || url.username || url.password || /[?#\\\s]/.test(data.endpoint) ||
                global.CreationCredentials.contains(data.endpoint)) throw Error();
          } catch {
            return { key: 'endpoint', message: '请填写不含凭据和查询参数的 HTTPS 地址。' };
          }
          const keys = headerKeys(data.headers);
          if (keys.length > 12 || new Set(keys.map(key => key.toLowerCase())).size !== keys.length ||
              keys.some(key => global.CreationCredentials.contains(key) || !/^[A-Za-z][\w-]{0,63}$/.test(key) ||
                /^(?:host|cookie|proxy-authorization|connection|content-length|transfer-encoding|constructor|prototype)$/i.test(key)))
            return { key: 'headers', message: '请只填写请求头名称，用逗号分隔。' };
        },
        submit(data) {
          const headers = Object.fromEntries(headerKeys(data.headers).map(key => [key, '']));
          const row = { type: 'http', url: new URL(data.endpoint).href, enabled: false, headers };
          draft = Object.freeze({ ok: true, name: 'MCP', text: JSON.stringify({ mcpServers: { MCP: row } }) });
          return restart();
        },
      });
    }
    function headerKeys(value) { return value ? value.split(/[,，]/).map(key => key.trim()) : []; }
    const verifyDraft = options.custom ? () => draft : options.copyFrom ? savedTemplate : options.dependency ? () => global.soduWorkAPI.personalPlugins.connectionDraft(
      options.dependency.id, options.dependency.checksum, options.dependency.name) :
      options.target ? () => bridge.connectorDraft(options.ref, options.target, options.revision) : undefined;
    const values = Object.create(null);
    let plan, oauth, templateKey, draft, selection, loginQuestion, setTls, tlsEnabled, resumeRead;
    const retry = run => action('retry', '重试', run);
    const restart = () => prepare(false);
    const edit = action('edit', '重新配置', () => { input = readInput = undefined; return options.custom ? endpointCard() : restart(); });
    const clear = () => {
      setTls = tlsEnabled = undefined;
      for (const key of Object.keys(values)) delete values[key];
      void plan?.cancel();
      plan = undefined;
    };
    flow.onDispose(() => { clear(); input = readInput = draft = selection = loginQuestion = options.endpoint = undefined; });
    function failed(error, fallback, again) {
      if (!flow.current()) return;
      const hint = service.errorMessage?.(error);
      flow.ask(hint || fallback, error?.field && plan?.fields.find(field => field.key === error.field)?.label,
        [...(again ? [retry(again)] : []), edit]);
    }
    function selectDatabase(requested) {
      const { provider } = input;
      const names = plan?.databaseInput?.names || databaseInput.names;
      const addressName = names[provider] || provider, requestedName = names[requested] || requested;
      function choose(key) {
        readInput = undefined;
        if (key !== provider) input = undefined;
        else input = { ...input, requested: key };
        // Changing the database starts a fresh catalog setup, never a modified copy of a verified draft.
        if (plan?.database !== key || !draft) {
          templateKey = 'connector-' + key;
          draft = undefined;
        }
        return restart();
      }
      flow.ask('数据库类型与地址不一致', join(t('所选数据库') + ' ' + requestedName, t('地址类型') + ' ' + addressName), [
        action('use-address', t('使用地址连接') + ' ' + addressName, () => choose(provider),
          ['1', addressName, provider, '按 ' + addressName + ' 连接'], true),
        action('use-requested', t('重新填写地址') + ' · ' + requestedName, () => choose(requested), ['2', requestedName, requested]),
      ]);
    }
    async function load() {
      try {
        if (options.name && input && input.provider !== input.requested) return selectDatabase(input.requested);
        if (service.managedId?.(options.provider)) {
          templateKey = options.provider;
        } else if (options.runtime && options.provider) {
          templateKey = 'connector-' + options.provider;
        } else if (input?.takePassword) {
          templateKey = 'connector-' + input.provider;
        } else if (options.name) {
          const catalog = await api.capabilityCatalog();
          if (!flow.current()) return;
          if (options.byScheme) {
            const parsed = readInput(databaseInput.catalog(catalog.mcpTemplates));
            if (!parsed?.uri) return flow.skip();
            templateKey = 'connector-' + parsed.provider;
            return restart();
          }
          const name = normalize(options.name);
          const matches = catalog.mcpTemplates.filter(item => (item.configurable || labels?.isSystem(item.key)) &&
            [item.name, item.key.replace(/^connector-/, '')].some(value => normalize(value) === name));
          if (matches.length === 1) templateKey = matches[0].key;
          else {
            const directory = await api.myMcpServers();
            if (!flow.current()) return;
            const published = (directory.managedBindings || []).filter(binding =>
              service.managedId(binding.id) && normalize(binding.label) === name);
            if (!published.length) return flow.skip();
            if (published.length > 1) return flow.ask('这次使用哪个连接？', '', published.map((binding, index) =>
              action('binding-' + index, join(binding.label, binding.environment, binding.id), () => {
                templateKey = binding.id;
                return restart();
              })));
            templateKey = published[0].id;
          }
        } else {
          flow.busy('正在核对连接配置…');
          draft = await verifyDraft();
          if (!flow.current()) return;
          if (options.copyFrom && draft?.managed) {
            templateKey = draft.managed;
            draft = undefined;
          } else if (!draft?.ok) throw Error();
        }
        return restart();
      } catch {
        if (flow.current()) flow.ask('暂时无法核对连接目标，请重试。', '', [retry(load)]);
      }
    }
    function resolveRoute(question, previous) {
      const { kind, target, bindings } = question;
      const select = value => {
        selection = value;
        return restart();
      };
      if (kind === 'discover') {
        loginQuestion = question;
        return global.SoduWorkConnectorLogin.start({ flow, question, select, edit, previous,
          automatic: options.custom || selection?.mode === 'login' });
      }
      if (kind === 'binding') return flow.ask('这次使用哪个连接？', target, bindings.map((item, index) =>
        action('binding-' + index, join(item.label, item.environment, t(item.actor === 'service' ? '团队账号' : '个人'), item.id),
          () => select({ mode: selection?.mode, id: item.id, revision: item.revision }))));
      if (kind === 'method') return flow.ask('这个服务如何获取凭据？', target, [
        action('login', '网页登录', () => select({ mode: 'login' })),
        action('static', '使用固定密钥', () => select({ mode: 'static' })),
      ]);
      const login = kind === 'login';
      return flow.ask(login ? '此服务需要登录授权' : '连接要求与授权策略不匹配',
        join(target, t(login ? '请管理员在当前 Hub 为此地址开通登录授权。' : '请管理员核对鉴权方式和工具范围。')),
        [action('retry', '重新检查', restart, ['重试'], true)]);
    }
    async function prepare(writes) {
      clear();
      flow.busy('正在核对连接配置…');
      try {
        const result = await service.prepare({ templateKey, draft, verifyDraft, api, isCurrent: flow.current, allowWrites: writes,
          studio: !!options.target || !!options.custom, selection,
          reconnectId: independent ? undefined : options.reconnectId, renewalChecked: options.runtime === true });
        if (!flow.current()) return void result.cancel?.();
        if (result.question?.kind === 'unavailable') return flow.ask('暂时无法验证企业授权，请稍后重试。', '',
          [action('retry', '重新检查', restart, ['重试'], true)]);
        resumeRead = options.runtime && options.reconnectId && result.oauth && result.managed?.actor === 'user' &&
          !result.managed.independentTags && !independent && result.managed.flow === 'authorizationCodePkce';
        if ((options.renewing && !resumeRead) || (resumeRead && result.name !== options.expectedName)) {
          await result.cancel?.();
          return flow.finish('暂时无法重新授权', '', false);
        }
        if (resumeRead) {
          plan = result;
          return flow.ask(options.title, join(plan.name, display(tags), plan.managed.environment,
            t('验证原账号后将保存授权，继续这次只读查询。')), [
            action('oauth', '登录并继续', authorize, ['登录'], true),
          ]);
        }
        if (result.question) return resolveRoute(result.question);
        plan = result;
        if (readInput && plan.databaseInput && !options.runtime && !options.dependency) {
          input = readInput(plan.databaseInput, plan.database);
          if (input) tags = input.tags;
        }
        readInput = undefined;
        if (input && plan.databaseInput && !options.runtime && !options.dependency) {
          const requested = input.requested !== input.provider ? input.requested : plan.database;
          if (requested !== input.provider && plan.databaseInput.names[requested]) return selectDatabase(requested);
          if (plan.database === input.provider) applyInput(input);
        }
        if (options.dependency && plan.name !== options.dependency.name) {
          clear();
          return flow.finish('已有同名连接，已保留原配置。', '', false);
        }
        if (plan.managed) {
          if (plan.managed.selfService) return plan.fields.length ? credentials(true) : authorize();
          if (plan.managed.independentTags) {
            independent = true;
            tags = plan.managed.independentTags;
            if (plan.managed.personal) return flow.ask('原连接无法续期，请新增独立连接。', display(tags), [
              action('new', '新增连接', restart, [], true),
            ]);
          }
          if (independent) return flow.ask('原连接无法续期，请新增独立连接。', join(plan.name, t('只读'), scope()), [
            action('new', plan.managed.actor === 'service' ? '使用团队账号' : '新增连接', () => collect(), [], true),
          ]);
          return flow.ask(join(plan.name, t('只读')), scope(), [
            action('read', plan.managed.actor === 'service' ? '使用团队账号' : '继续连接', chooseAccount, [], true),
          ]);
        }
        if (options.runtime) {
          if (!plan.tools.length) return flow.finish('此连接没有可用的只读操作', '', false);
          if (plan.oauth?.pinned) {
            return flow.ask(options.title, join(plan.name, display(tags),
              t('仅限读取。登录后将在当前 Hub 和执行机验证，保存并继续。')), [
              action('oauth', '登录并继续', () => credentials(true), ['登录'], true),
            ]);
          }
          if (options.reconnectId) return flow.finish('暂时无法重新授权', '', false);
          return flow.ask(options.title, join(scope(), t('只读')), [
            action('read', '继续连接', chooseAccount, [], true),
          ]);
        }
        if (writes) return chooseAccount();
        const choices = [];
        if (plan.unknownScope || plan.tools.length) choices.push(action('read', plan.unknownScope ? '继续核对' : '只读',
          chooseAccount, plan.unknownScope ? ['继续'] : ['只读访问', '只查询', '只看邮件', '收邮件', 'read only'], true));
        if (plan.canAllowWrites) choices.push(action('write', '允许写入', () => prepare(true), ['读写', '允许读写']));
        flow.ask(plan.name + ' · ' + t('需要哪些权限？'), scope(), choices);
      } catch (error) {
        selection = undefined;
        failed(error, '无法准备连接，请重试。');
      }
    }
    function scope() {
      if (plan.managed) return join(plan.managed.environment, t(plan.managed.actor === 'service' ? '团队账号' : '个人'),
        plan.oauth && t('网页登录'),
        plan.target, plan.tools.map(item => item.name).join(', '), display(tags));
      if (plan.system) return join(display(tags), plan.target, plan.permissions.map(t).join(', '),
        t('将启动目录指定的本地工具并检查工具列表。'));
      if (plan.unknownScope) return join(display(tags), plan.target, t('远程服务自行声明权限，可能包含写入操作。'));
      const gmail = { list_labels: '查看标签', list_messages: '搜索邮件', get_message: '读取邮件', send_message: '发送邮件' };
      const describe = tool => templateKey === 'connector-gmail' && Object.hasOwn(gmail, tool.name) ? t(gmail[tool.name]) : tool.name;
      return join(display(tags), plan.target !== plan.name && plan.target, plan.tools.map(describe).join(', '),
        !plan.allowWrites && plan.canAllowWrites && t('默认关闭') + ' ' + plan.writeTools.map(describe).join(', '));
    }
    function reuseAction(item, index) {
      return action('reuse-' + index, join(item.company ? t('团队') : t('个人'), item.name, display(item.tags)), async () => {
        const check = plan.requiresProbe;
        flow.busy(check ? '正在测试连接…' : '正在核对连接配置…', true);
        try {
          const result = await plan.reuse(item.id);
          if (flow.current()) flow.finish(t('已复用连接') + ' ' + result.name, join(check && testLabel(result), t('未修改原有权限。')), true, result.id);
        } catch (error) {
          if (flow.current() && plan?.managed && error?.code === 'new_connection') {
            independent = true;
            if (!tags.length) tags = item.tags || [];
            return restart();
          }
          failed(error, '已有连接发生变化，请重新选择。');
        }
      });
    }
    function chooseAccount() {
      const add = () => distinguish(flow, plan.existing, tags, next => { tags = next; return collect(); });
      if (options.copyFrom) return add();
      if (options.dependency || !plan.existing.length) return collect();
      flow.ask('要复用已有连接，还是新增一个？', join(scope(),
        plan.database && t('复用前会对已有连接执行只读测试。')), [
        ...plan.existing.map(reuseAction),
        action('new', '新增连接', add),
      ]);
    }
    function applyInput(source) {
      const { host, port, database, user, authDb, srv } = plan.setup;
      const allowed = new Set([host, port, database, user, authDb, srv]);
      for (const field of plan.fields) {
        if (field.secret || !allowed.has(field.key) || !Object.hasOwn(source.values, field.key)) continue;
        const value = source.values[field.key];
        if (value && plan.accepts(field, value)) values[field.key] = value;
        else delete values[field.key];
      }
    }
    function tlsStatus() {
      return setTls && t(tlsEnabled ? 'TLS 已开启' : 'TLS 已关闭（明文连接）');
    }
    function chooseTls(done) {
      const select = enabled => {
        setTls(enabled);
        tlsEnabled = enabled;
        return done();
      };
      flow.ask(join(plan.name, t('开启 TLS 加密吗？')), join(
        plan.setup.tls.mode === 'scheme' && t('开启使用 HTTPS，关闭使用 HTTP。已填写的端口保持不变。'),
        t('关闭后，凭据和数据可能以明文传输。')), [
        action('tls-on', '开启 TLS（推荐）', () => select(true), ['开启 TLS', '开启', '启用', '是', 'on', 'yes'], true),
        action('tls-off', '关闭 TLS', () => select(false), ['关闭', '不启用', '否', 'off', 'no']),
      ]);
    }
    function changeTls(done = confirmTest) {
      return setTls ? [action('change-tls', '修改 TLS', () => chooseTls(done))] : [];
    }
    function acceptsSrv(host, port, portField) {
      return port === portField?.default && !/^(?:localhost|[0-9.]+|::1)$/i.test(host);
    }
    function changeDetails() {
      if (!plan.database || oauth || plan.managed) return [];
      const { host, port, database, user, srv, tls, authDb } = plan.setup;
      const endpoint = tls?.mode === 'scheme' ? tls.key : undefined;
      // Only reviewed address and account roles can be corrected here. Keep
      // scopes, transport policy and authorization on their own cards.
      const fields = plan.fields.filter(field => !field.secret && [host, port, database, user, endpoint].includes(field.key));
      if (!fields.length) return [];
      return [action('change-details', '修改连接信息', () => flow.form(plan.name,
        join(t('填写内容不会进入对话。'), credentialFields().length && t('更改地址、端口或账号后，需要重新填写凭据。')), {
          fields,
          prefill: key => values[key],
          check(data) {
            for (const field of fields) {
              const { key } = field;
              if (!plan.accepts(field, data[key])) return { key, message: key === port ?
                '端口应为 1 到 65535 之间的整数。' : '输入无效，请按要求重新填写。' };
            }
            if (endpoint && global.SoduWorkConnectorConfig.tlsEnabled(plan.setup, data) !==
                global.SoduWorkConnectorConfig.tlsEnabled(plan.setup, values))
              return { key: endpoint, message: '请保持原协议，使用「修改 TLS」切换加密方式。' };
            if (srv && values[srv] === 'true' && !acceptsSrv(data[host], data[port], fields.find(field => field.key === port)))
              return { key: host, message: '输入无效，请按要求重新填写。' };
          },
          submit(data) {
            let changedTarget = false;
            for (const { key, default: fallback } of fields) {
              const value = data[key] || fallback;
              if (key !== database && value !== (values[key] || fallback)) changedTarget = true;
              values[key] = value;
            }
            if (!changedTarget) return confirmTest();
            input = undefined;
            for (const field of plan.fields) if (field.secret) delete values[field.key];
            if (authDb && !values[user]) delete values[authDb];
            // Recompute local TLS flags if the new address crosses the loopback boundary.
            setTls?.(tlsEnabled);
            return authentication();
          },
        }))];
    }
    function changeAuthDb() {
      if (plan.database !== 'mongodb' || !values[plan.setup.user]) return [];
      const key = plan.setup.authDb;
      const field = plan.fields.find(item => item.key === key && !item.secret);
      if (!field) return [];
      return [action('change-auth-db', '修改鉴权数据库', () => {
        flow.form(plan.name, t('请填写创建该账号时使用的数据库名，例如 admin。业务库和其他连接设置保持不变。'), {
          fields: [{ ...field, required: true }],
          prefill: () => values[key],
          check: data => data[key] && plan.accepts(field, data[key]) ? null :
            { key, message: '输入无效，请按要求重新填写。' },
          submit(data) {
            values[key] = data[key];
            return confirmTest();
          },
        });
      })];
    }
    function collect(showScopes = false) {
      const { setup } = plan;
      const { tls, host, port, user, authDb, srv } = setup;
      const portField = plan.fields.find(item => item.key === port);
      const supplied = plan.database && input?.provider === plan.database;
      const fields = plan.fields.filter(item => {
        const key = item.key;
        if (item.secret || tls && (key === tls.local || tls.mode !== 'scheme' && key === tls.key)) return false;
        if (plan.database && ['VERIFY_TABLE', 'READ_TABLES'].includes(key)) return false;
        if ((supplied || showScopes) && values[key]) return false;
        if (supplied && input.uri && key === port && item.default && !Object.hasOwn(input.values, key)) {
          values[key] = item.default;
          return false;
        }
        if (key === authDb && plan.database === 'mongodb' && !item.required) return false;
        if (key === srv && !acceptsSrv(values[host], values[port] || portField?.default, portField)) return false;
        return true;
      });
      const scopedField = field => plan.database && plan.allowWrites &&
        /^(?:DATA|SCHEMA)_WRITE_SCOPE$|_INSERT_(?:TABLES|COLLECTIONS|PREFIXES)$/.test(field.key);
      const scopedFields = fields.filter(scopedField);
      const visibleFields = showScopes ? scopedFields : fields.filter(field => !scopedField(field));
      function proceed() {
        setTls = transport(plan, values);
        return setTls ? chooseTls(authentication) : authentication();
      }
      if (!visibleFields.length) return chooseWriteScope();
      const canPaste = !options.runtime && !options.dependency && visibleFields.some(item => item.key === host);
      const portError = '端口应为 1 到 65535 之间的整数。';
      const invalid = '输入无效，请按要求重新填写。';
      // Resolve a pasted address before checking missing fields. Only declared
      // database roles can be filled this way. TLS and grants stay separate.
      function parse(data) {
        const address = data[host];
        const source = canPaste && address && /:\/\/|[\s，,=]/.test(address)
          ? plan.databaseInput?.read(address, plan.database) : undefined;
        if (source?.uri && source.provider !== plan.database) return { source, mismatch: true };
        const filled = Object.create(null);
        if (source?.values[host]) {
          for (const field of plan.fields) {
            const key = field.key;
            if (field.secret || ![host, port, user, authDb, srv, setup.database].includes(key) ||
                !Object.hasOwn(source.values, key)) continue;
            if (!source.values[key] || !plan.accepts(field, source.values[key]))
              return { problem: { key: host, message: key === port ? portError : invalid } };
            filled[key] = source.values[key];
          }
        } else {
          const pair = portField && address && /^([^:]+):(\d+)$/.exec(address);
          if (pair) {
            if (!plan.accepts(portField, pair[2])) return { problem: { key: host, message: portError } };
            filled[host] = pair[1];
            filled[port] = pair[2];
          }
        }
        for (const field of visibleFields) {
          const key = field.key;
          const raw = data[key] || field.default || '';
          if (key !== host && filled[key] && raw && raw !== field.default && raw !== filled[key])
            return { problem: { key, message: invalid } };
          const value = filled[key] || raw;
          if (!plan.accepts(field, value)) return { problem: { key, message: key === port ? portError :
            key === host ? '请检查主机地址，连接串中不能包含密码。' : invalid } };
          filled[key] = value;
        }
        if (plan.database && plan.allowWrites && showScopes && scopedFields.length &&
            !scopedFields.some(field => filled[field.key] || values[field.key]))
          return { problem: { key: scopedFields[0].key, message: '请填写至少一个授权范围，或返回选择全部资源。' } };
        if (authDb && !(filled[user] || values[user])) delete filled[authDb];
        if (srv && filled[srv] === 'true' && !acceptsSrv(filled[host] || values[host], filled[port] || values[port], portField))
          return { problem: { key: srv, message: invalid } };
        return { filled, source };
      }
      const card = visibleFields.map(field => field.key === host ? {
        ...field, label: '主机地址', joinLines: true,
        example: 'db.example.com' + (portField?.default ? ':' + portField.default : ''),
      } : field);
      function chooseWriteScope() {
        if (!scopedFields.length) return proceed();
        flow.ask(join(plan.name, t('写入范围')), t('授权范围适用于当前数据库。每次变更仍需确认。'), [
          action('all-resources', '全部资源', () => {
            for (const field of scopedFields) values[field.key] = '*';
            return proceed();
          }, ['全部表', '所有表', '全部数据库'], true),
          action('limited-resources', '按资源限制权限', () => collect(true)),
        ]);
      }
      flow.form(join(plan.name, t('连接信息')), join(t('填写内容不会进入对话。'),
        plan.allowWrites && setup.writeHint && t(setup.writeHint),
        canPaste && t('填写主机地址，或粘贴不含密码的数据库连接串。')), {
        fields: card,
        check: data => parse(data).problem,
        submit(data) {
          const { filled, source, mismatch } = parse(data);
          if (source) input = source;
          if (mismatch) return selectDatabase(plan.database);
          Object.assign(values, filled);
          return showScopes ? proceed() : chooseWriteScope();
        },
      });
    }
    function credentialFields() {
      const fields = plan.credentialFields(values, tlsEnabled);
      if (!needsLocalCa()) return fields;
      return fields.map(item => item.key === plan.setup.tls.ca ? { ...item, required: true } : item);
    }
    // Older Hubs only enforce TLS on loopback when a CA is supplied.
    function needsLocalCa() {
      return tlsEnabled && plan.setup.tls.mode === 'disable' &&
        !global.SoduWorkConnectorConfig.tlsEnabled(plan.setup, values);
    }
    function authentication() {
      const fields = credentialFields();
      if (needsLocalCa() && !fields.some(field => field.key === plan.setup.tls.ca))
        return flow.ask('当前 Hub 的本机 TLS 连接需要 CA 证书。', '', [...changeTls(authentication), edit]);
      if (plan.managed && plan.oauth) return flow.ask(join(plan.name, t('授权登录')), join(scope(), plan.oauth.scopes.join(' ')), [
        action('oauth', '登录并继续', authorize, ['登录'], true),
      ]);
      if (plan.managed && !fields.length) return authorize();
      if (!fields.length) return confirmTest();
      if (!plan.oauth) return credentials(false);
      flow.ask(join(plan.name, t('如何授权？')), join(plan.target !== plan.name && plan.target,
        plan.oauth.scopes.join(' '), plan.oauth.provider === 'api' && plan.oauth.redirectUri), [
        action('oauth', t('授权登录') + ' ' + plan.oauth.label, () => credentials(true), ['授权登录'], true),
        action('credentials', '填写凭据', () => credentials(false)),
      ]);
    }
    function credentials(useOAuth) {
      oauth = useOAuth;
      const secrets = credentialFields().filter(field => !oauth || field.key !== plan.oauth.tokenField);
      if (!secrets.length) return authorize();
      const buttons = [];
      const docs = plan.officialDocs?.[0];
      if (docs) buttons.push(action('docs', '查看官方授权说明', async () => {
        await global.soduWorkAPI.openExternal(docs);
        if (flow.current()) return credentials(useOAuth);
      }));
      buttons.push(edit);
      const gmail = templateKey === 'connector-gmail' && !plan.oauth;
      flow.form(join(plan.name, t('填写凭据')), join(t('填写内容不会进入对话。'),
        plan.managed && plan.oauth?.source !== 'local' && t('下一步将提交至当前 Hub 授权。'),
        input?.ignored && t('未应用额外的连接串参数，请核对后继续。'),
        needsLocalCa() && t('当前 Hub 的本机 TLS 连接需要 CA 证书。'),
        gmail && (plan.allowWrites ? t('请准备具有 Gmail 读取和发送权限的 Google 访问令牌。') :
          t('请准备具有 gmail.readonly 权限的 Google 访问令牌。'))), {
        fields: secrets.map(field => ({ ...field, paste: text => global.SoduWorkConnectorConfig.credentialPaste(field.key, text) })),
        prefill: key => values[key] ?? input?.takePassword?.(plan, values, key),
        check(data) {
          for (const field of secrets) {
            if (field.required && !data[field.key]) return { key: field.key, message: '请先填写这一项。' };
            if (!plan.acceptsCredential(field.key, data[field.key]))
              return { key: field.key, message: '输入无效，请按要求重新填写。' };
          }
        },
        submit(data) {
          for (const { key } of secrets) {
            if (data[key]) values[key] = data[key];
            else delete values[key];
          }
          return oauth || plan.managed ? authorize() : confirmTest();
        },
      }, buttons);
    }
    async function authorize() {
      flow.busy(plan.oauth ? '请在官方页面完成授权，完成后会自动继续。' : '正在核对连接配置…', true);
      try {
        const result = await plan.authorize(values);
        if (!flow.current()) return;
        if (resumeRead) return test();
        if (options.runtime && plan.oauth?.pinned) {
          const matches = plan.existing.filter(item => !item.company && result.matchingConnectorIds?.includes(item.id));
          if (matches.length && !options.reconnectId) return flow.ask('要复用已有连接，还是新增一个？', result.accountHint,
            [...matches.map(reuseAction), action('new', '新增连接', test)]);
          return test();
        }
        if (!options.dependency && !independent && result.matchingConnectorIds?.length) {
          const matches = plan.existing.filter(item => !item.company && result.matchingConnectorIds.includes(item.id));
          if (matches.length) return flow.ask('要复用已有连接，还是新增一个？',
            join(result.accountHint, t('此账号已有可复用的连接。')), [
              ...matches.map(reuseAction),
              action('new', '新增连接', () => confirmTest(result.accountHint)),
            ]);
        }
        confirmTest(result.accountHint);
      } catch (error) {
        if (flow.current() && plan?.managed?.selfService && loginQuestion) {
          const previous = selection.discovery;
          clear();
          return flow.ask(service.errorMessage(error) || '授权未完成，请重试。', '', [
            action('settings', '授权设置', () => resolveRoute(loginQuestion, previous)), edit,
          ]);
        }
        failed(error, '授权未完成，请重试。', plan?.managed?.flow === 'personalKey' ? () => credentials(false) : authorize);
      } finally {
        delete values.PERSONAL_API_KEY;
        delete values.GATEWAY_KEY;
      }
    }
    function testLabel(result) {
      if (plan.database && result.verificationScope === 'table_read') return t('目标表只读检查通过');
      if (plan.database && plan.setup.auth?.mode === 'file') return t('SQLite 文件已通过只读检查');
      if (plan.database) return t(result.authenticationTested ? '数据库连接和账号验证通过' : '数据库可达，未验证账号身份');
      return t(result.authenticationTested ? '身份验证通过' : '配置检查通过，尚未验证账号身份');
    }
    function chooseTable(key = 'VERIFY_TABLE') {
      const field = plan.fields.find(item => item.key === key);
      flow.form(plan.name, t('填写内容不会进入对话。'), {
        fields: [field],
        check: data => plan.accepts(field, data[key]) ? null : { key, message: '输入无效，请按要求重新填写。' },
        submit(data) {
          if (data[key]) values[key] = data[key];
          else delete values[key];
          confirmTest();
        },
      });
    }
    function confirmTest(accountHint = '') {
      if (needsLocalCa()) return authentication();
      const canCheckTable = plan.database && plan.fields.some(item => item.key === 'VERIFY_TABLE' && item.pattern) &&
        plan.tools.some(item => item.name === 'read_rows');
      const canLimit = canCheckTable && plan.fields.some(item => item.key === 'READ_TABLES' && item.pattern);
      flow.ask(join(plan.name, t('现在测试连接吗？')), join(tlsStatus(), accountHint, scope(),
        canCheckTable && values.VERIFY_TABLE,
        canLimit && values.READ_TABLES && join(t('限制读取范围'), values.READ_TABLES),
        plan.database && t('仅执行只读探测，不查询业务记录，不验证写入权限。'),
        t(plan.managed ? '由当前 Hub 验证企业授权。' : '配置及凭据将提交至当前 Hub 和执行机进行测试，暂不保存。')), [
        action('probe', '测试连接', test, ['测试', '开始测试', 'test'], true),
        ...changeTls(),
        ...(canCheckTable ? [action('table', '指定测试表', chooseTable)] : []),
        ...(canLimit ? [action('limit', '限制读取范围', () => chooseTable('READ_TABLES'))] : []), edit,
      ]);
    }
    async function test() {
      flow.busy('正在测试连接…', true);
      try {
        const result = await plan.probe(values);
        if (!flow.current()) return;
        if (resumeRead) {
          if (result.authenticationTested !== true) return flow.finish('账号或权限验证未通过', '', false);
          return save();
        }
        if (options.runtime && oauth && plan.oauth?.pinned && result.authenticationTested)
          return save();
        const confirm = () => flow.ask(join(plan.name, testLabel(result)),
          join(tlsStatus(), scope(), plan.database && values.READ_TABLES && join(t('限制读取范围'), values.READ_TABLES),
            plan.database && t('实际读写权限以使用时为准。'), t('确认后会保存到当前 Hub 并启用。')), [
            action('save', '确认启用', save, ['确认保存并启用', '保存并启用', 'enable'], true),
            ...(!options.reconnectId || independent ? [action('tags', '编辑标签', () => editLabels(flow, tags, next => { tags = next; return confirm(); }))] : []), edit,
          ]);
        confirm();
      } catch (error) {
        if (!flow.current()) return;
        const table = error?.code === 'dbTable' && values.VERIFY_TABLE;
        const correctable = ['dbAuth', 'dbProbe', 'dbTable', 'sqlite', 'needs_auth', 'probe', 'preflight', 'fields', 'credentials'].includes(error?.code);
        const details = correctable ? changeDetails() : [];
        const reenter = correctable && !oauth && credentialFields().length;
        if (setTls || table || reenter || details.length) return flow.ask(service.errorMessage(error) || '测试未通过，请检查连接信息。',
          tlsStatus(), [retry(test), ...details, ...changeTls(),
            ...(['dbAuth', 'needs_auth'].includes(error?.code) ? changeAuthDb() : []),
            ...(table ? [action('table', '指定测试表', chooseTable)] : []),
            ...(reenter ? [action('credentials', '填写凭据', () => credentials(false))] : []), edit]);
        failed(error, '测试未通过，请检查连接信息。', test);
      }
    }
    async function save() {
      flow.busy('正在保存并启用连接…');
      try {
        const result = await plan.save(values, tags);
        if (!flow.current()) return;
        flow.finish(t('已保存并启用') + ' ' + result.name, join(result.tagsSaved === false ?
          t('连接已保存，标签未保存，请更新 Hub 后重试。') : display(tags), plan.database ? testLabel(result) :
          !result.authenticationTested && t('尚未验证账号身份。'),
          !result.available && t('管理员尚未开放 mcp-tools，当前暂不可用。')), true, result.id);
      } catch (error) { failed(error, '未能确认保存结果，请重新核对。'); }
    }
    return options.custom ? endpointCard() : load();
  }
  // A plugin binds connectors by their exact names. Never substitute a
  // similarly named account or modify an existing grant during installation.
  async function dependencies(flow, plugin, title, detail) {
    const pending = [...new Set(plugin.dependencyReadiness.requiredMcp)];
    flow.busy('正在核对连接配置…');
    let catalog;
    try { catalog = await global.SoduWorkAPI.myMcpServers(); }
    catch { return flow.finish(title, '暂时无法读取连接器目录，请稍后重试'); }
    if (!flow.current()) return;
    const active = new Set([...(catalog.enabledCompany || []),
      ...(catalog.personal || []).filter(item => item.enabled && !labels?.isManaged?.(item.templateKey)).map(item => item.name)]);
    function next(status, note) {
      if (!flow.current()) return;
      const name = pending.find(item => !active.has(item));
      if (!name) return flow.finish(status, note);
      if (catalog.personal?.some(item => item.name === name && labels?.isManaged?.(item.templateKey)))
        return flow.finish(status, join(note, name, t('企业授权连接仅限在普通对话中只读使用。')));
      const declared = plugin.capabilities?.resources?.some(item =>
        item.kind === 'reference' && item.path === 'references/connections/' + name + '.mcp.json');
      if (!declared) return flow.finish(status, join(note, t('插件缺少可验证的连接模板'), name));
      flow.ask(status, join(note, t('插件还需要连接'), name), [
        action('connect', '继续连接', () => {
          const hooks = [];
          const cleanup = () => { for (const fn of hooks.splice(0)) fn(); };
          flow.onDispose(cleanup);
          return start({ ...flow, onDispose: hook => hooks.push(hook), finish(message, hint, ok = true) {
            cleanup();
            if (!ok) return flow.finish(message, hint);
            active.add(name);
            next(message, hint);
          } }, { dependency: { id: plugin.pluginId, checksum: plugin.checksum, name } });
        }, ['连接'], true),
        action('later', '稍后配置', () => flow.finish(status, join(note, t('插件还需要连接'), name))),
      ]);
    }
    next(title, detail);
  }
  global.SoduWorkConnectorChat = Object.freeze({ request, start, dependencies });
})(window);
