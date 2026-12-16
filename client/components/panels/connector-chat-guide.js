/* Only user-authored service names and host-verified artifacts can start a connection. */
(function (global) {
  'use strict';
  const t = text => global.SoduWorkI18n?.translateText?.(text) || text;
  const action = (id, label, run, aliases = [], primary = false) => ({ id, label, run, aliases, primary });
  const join = (...items) => items.filter(Boolean).join(' · ');
  const normalize = text => String(text || '').toLowerCase().replace(/[\s_-]/g, '');
  const labels = global.SoduWorkConnectorTags;
  const display = tags => labels?.format(tags) || '';
  function request(text, state) {
    if (global.CreationCredentials.contains(text)) return;
    if (state?.assetId && state.operation === 'create' &&
        String(text || '').trim().split(/[，,。！!\n#]/, 1)[0].trim() === t('为当前连接添加另一个账号'))
      return { copyFrom:state.assetId, tags:labels?.suggest(text) };
    const command = String(text || '').trim().split(/[，,。！!\n#]/, 1)[0].trim()
      .replace(/^(?:请|麻烦)?(?:帮我|给我|为我|我想|我要)?(?:再)?(?:连接|接入|连上|添加|新增|创建|新建|配置|设置)\s*(?:另一个|一个|个(?!人)|我的)?|^connect (?:to )?/i, '')
      .replace(/(?:连接器|账号|账户|邮箱|数据库|に接続|에 연결)$/, '').trim();
    const provider = labels?.service(command);
    const name = provider || command.replace(/^[「“‘"](.+)[」”’"]$/, '$1').trim();
    if (!/^[\p{L}\d][\p{L}\d .+_/-]{0,63}$/u.test(name) || global.CreationCredentials.contains(name)) return;
    const tags = labels?.suggest(text, provider);
    const hints = tags?.length ? { tags } : {};
    if (/^(钉钉|dingtalk)$/i.test(name)) return { platform: 'dingtalk', ...hints };
    if (/^(飞书|feishu)$/i.test(name)) return { platform: 'feishu', ...hints };
    if (/^(企业微信|wecom)$/i.test(name)) return { platform: 'wecom', ...hints };
    return { name: /^(?:pg|postgresql)$/i.test(name) ? 'PostgreSQL' : name, ...hints };
  }

  function editLabels(flow, tags, done, distinguish = false) {
    const ask = error => flow.ask(error || (distinguish ? '如何区分这个新连接？' : '编辑标签'), join(display(tags),
      distinguish && t('可以填写团队、项目或环境，例如“财务，华东，生产”。'),
      t('请用逗号分隔多个标签，最多 10 个，每个最多 24 字。请勿填写敏感信息。')), [
      ...(tags.length ? [action('clear-tags', '清空标签', () => done([]))] : []),
      action('keep-tags', tags.length ? '保持不变' : '跳过', () => done(tags)),
    ], value => {
      let parsed;
      try { parsed = labels.parse(value); } catch { return ask('标签无效，请检查格式和长度。'); }
      return done(parsed);
    });
    return ask();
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
      global.SoduWorkCapabilities.openPlatform(key, createdHere ? { ...item, createdHere } : item, () => {
        if (!waiting || !flow.current()) return;
        waiting = false;
        flow.finish('已连接', join(t(key === 'feishu' ? '飞书' : '企业微信'), display(item?.tags)));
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

  async function start(flow, options) {
    if (options.platform) return platform(flow, options);
    let tags = options.tags || [];
    const api = global.SoduWorkAPI, service = global.SoduWorkConnectorChatService;
    const bridge = global.soduWorkAPI.conversationSession || global.soduWorkAPI.piSession;
    const files = global.soduWorkAPI.connectorSecrets;
    // Re-read the public endpoint and tool limits. Never copy an auth binding, key value, grant or old labels.
    async function savedTemplate() {
      const saved = (await api.myMcpServers()).personal?.find(item => item.id === options.copyFrom);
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
    const verifyDraft = options.copyFrom ? savedTemplate : options.dependency ? () => global.soduWorkAPI.personalPlugins.connectionDraft(
      options.dependency.id, options.dependency.checksum, options.dependency.name) :
      options.target ? () => bridge.connectorDraft(options.ref, options.target, options.revision) : undefined;
    const values = Object.create(null);
    let plan, fileId, secrets, oauth, templateKey, draft;
    const retry = run => action('retry', '重试', run);
    const restart = () => prepare(false);
    const edit = action('edit', '重新配置', restart);
    const clear = () => {
      if (fileId) void files.cancel(fileId).catch(() => {});
      fileId = undefined;
      for (const key of Object.keys(values)) delete values[key];
      void plan?.cancel();
      plan = undefined;
    };
    flow.onDispose(clear);
    function failed(error, fallback, again) {
      if (!flow.current()) return;
      const hint = service.errorMessage?.(error);
      flow.ask(hint || fallback, error?.field && plan?.fields.find(field => field.key === error.field)?.label,
        [...(again ? [retry(again)] : []), edit]);
    }
    async function load() {
      try {
        if (options.name) {
          const catalog = await api.capabilityCatalog();
          if (!flow.current()) return;
          const name = normalize(options.name);
          const matches = catalog.mcpTemplates.filter(item => (item.configurable || labels?.isSystem(item.key)) &&
            [item.name, item.key.replace(/^connector-/, '')].some(value => normalize(value) === name));
          if (matches.length !== 1) return flow.skip();
          templateKey = matches[0].key;
        } else {
          flow.busy('正在核对连接配置…');
          draft = await verifyDraft();
          if (!flow.current()) return;
          if (!draft?.ok) throw Error();
        }
        return restart();
      } catch {
        if (flow.current()) flow.ask('暂时无法核对连接目标，请重试。', '', [retry(load)]);
      }
    }
    async function prepare(writes) {
      clear();
      flow.busy('正在核对连接配置…');
      try {
        const result = await service.prepare({ templateKey, draft, verifyDraft, api, isCurrent: flow.current, allowWrites: writes });
        if (!flow.current()) return void result.cancel();
        plan = result;
        if (options.dependency && plan.name !== options.dependency.name) {
          clear();
          return flow.finish('已有同名连接，已保留原配置。', '', false);
        }
        if (writes) return chooseAccount();
        const choices = [];
        if (plan.unknownScope || plan.tools.length) choices.push(action('read', plan.unknownScope ? '继续核对' : '只读',
          chooseAccount, plan.unknownScope ? ['继续'] : ['只读访问', '只查询', '只看邮件', '收邮件', 'read only'], true));
        if (plan.canAllowWrites) choices.push(action('write', '允许写入', () => prepare(true), ['读写', '允许读写']));
        flow.ask(plan.name + ' · ' + t('需要哪些权限？'), scope(), choices);
      } catch (error) { failed(error, '无法准备连接，请重试。'); }
    }
    function scope() {
      if (plan.system) return join(display(tags), plan.target, plan.permissions.map(t).join(', '),
        t('将启动目录指定的本地工具并检查工具列表。'));
      if (plan.unknownScope) return join(display(tags), plan.target, t('远程服务自行声明权限，可能包含写入操作。'));
      const gmail = { list_labels: '查看标签', list_messages: '搜索邮件', get_message: '读取邮件', send_message: '发送邮件' };
      const describe = tool => templateKey === 'connector-gmail' && Object.hasOwn(gmail, tool.name) ? t(gmail[tool.name]) : tool.name;
      return join(display(tags), plan.target !== plan.name && plan.target, plan.tools.map(describe).join(', '),
        !plan.allowWrites && plan.canAllowWrites && t('默认关闭') + ' ' + plan.writeTools.map(describe).join(', '));
    }
    function chooseAccount() {
      const add = () => distinguish(flow, plan.existing, tags, next => { tags = next; return collect(); });
      if (options.copyFrom) return add();
      if (options.dependency || !plan.existing.length) return collect();
      flow.ask('要复用已有连接，还是新增一个？', join(scope(),
        plan.database && t('复用前会对已有连接执行只读测试。')), [
        ...plan.existing.map((item, index) => action('reuse-' + index, join(item.company ? t('团队') : t('个人'), item.name, display(item.tags)),
          async () => {
            flow.busy(plan.database ? '正在测试连接…' : '正在核对连接配置…', true);
            try {
              const result = await plan.reuse(item.id);
              flow.finish(t('已复用连接') + ' ' + result.name, join(plan.database && testLabel(result), t('未修改原有权限。')));
            } catch (error) { failed(error, '已有连接发生变化，请重新选择。'); }
          })),
        action('new', '新增连接', add),
      ]);
    }
    function collect(index = 0) {
      const field = plan.fields.filter(item => !item.secret)[index];
      if (!field) return authentication();
      const set = value => {
        values[field.key] = value;
        collect(index + 1);
      };
      const buttons = field.type === 'boolean' ? [
        action('yes', '是', () => set('true'), ['yes', 'true'], field.default === 'true'),
        action('no', '否', () => set('false'), ['no', 'false'], field.default === 'false'),
      ] : field.default ? [action('default', join(t('使用默认值'), field.default), () => set(field.default), ['默认'])]
        : field.required ? [] : [action('skip', '跳过', () => set(''))];
      flow.ask(join(plan.name, field.label), join(field.key, field.example, t('请在对话中回复，勿发送凭据。')),
        buttons, field.type === 'boolean' ? null : value => {
          if (value.length > 16384 || /[\x00-\x1f\x7f]/.test(value) || field.pattern && !new RegExp(field.pattern).test(value))
            return collect(index);
          set(value);
        });
    }
    function credentialFields() {
      return plan.fields.filter(item => {
        if (!item.secret || !plan.database) return item.secret;
        if (item.key.endsWith('_CA_PEM') && (values.DISABLE_TLS === 'true' || values.REDIS_TLS === 'false')) return false;
        if (item.key === 'ES_API_KEY' && values.ES_USERNAME || item.key === 'ES_PASSWORD' && !values.ES_USERNAME) return false;
        if (item.key === 'MONGO_PASSWORD' && !values.MONGO_USER) return false;
        return true;
      }).map(item => plan.database && (item.key === 'MONGO_PASSWORD' && values.MONGO_USER ||
        item.key === 'REDIS_PASSWORD' && values.REDIS_USER) ? { ...item, required: true } : item);
    }
    function authentication() {
      const fields = credentialFields();
      if (!fields.length) return confirmTest();
      const buttons = [];
      if (plan.oauth) buttons.push(action('oauth', t('授权登录') + ' ' + plan.oauth.label, () => credentials(true), ['授权登录'], true));
      buttons.push(action('file', '打开本机凭据文件', () => credentials(false), ['打开文件', '填写凭据'], !plan.oauth));
      if (!fields.some(field => field.required)) buttons.push(action('skip', '跳过', confirmTest));
      const docs = plan.officialDocs?.[0];
      if (docs) buttons.push(action('docs', '查看官方授权说明', async () => {
        await global.soduWorkAPI.openExternal(docs);
        if (flow.current()) authentication();
      }));
      const gmail = templateKey === 'connector-gmail' && !plan.oauth;
      flow.ask(join(plan.name, t('如何授权？')), join(plan.target !== plan.name && plan.target,
        fields.map(field => field.label).join(', '), plan.oauth?.scopes?.join(' '),
        gmail && (plan.allowWrites ? t('请准备具有 Gmail 读取和发送权限的 Google 访问令牌。') :
          t('请准备具有 gmail.readonly 权限的 Google 访问令牌。')),
        gmail && t('令牌过期后需重新授权。'), plan.oauth?.redirectUri, t('不要把凭据发到对话中。')), buttons);
    }
    function credentials(useOAuth) {
      oauth = useOAuth;
      secrets = credentialFields().filter(field => !oauth || field.key !== plan.oauth.tokenField);
      if (!secrets.length) return authorize();
      return openFile();
    }
    async function openFile() {
      flow.busy('正在打开本机凭据文件…');
      if (fileId) await files.cancel(fileId).catch(() => {});
      if (!flow.current()) return;
      fileId = undefined;
      const result = await files?.open({ locale: global.SoduWorkI18n?.getLocale?.(),
        fields: secrets.map(({ key, label, required }) => ({ key, label: t(label), required })) })
        .catch(() => null);
      if (!flow.current()) {
        if (result?.ok) await files.cancel(result.id);
        return;
      }
      if (!result?.ok) return flow.ask('无法打开本机凭据文件。', result?.reason, [retry(openFile), edit]);
      fileId = result.id;
      waitForFile();
    }
    function waitForFile(problem) {
      flow.ask(problem || '请在本机文件中填写凭据', join(secrets.map(item => item.key).join(', '),
        t('填在等号右侧，保存并关闭文件后回复“已填写”。读取后删除临时文件，15 分钟内有效。')), [
        action('ready', '已填写', async () => {
          flow.busy('正在读取凭据…');
          const result = await files.read(fileId).catch(() => null);
          if (!flow.current()) return;
          if (!result?.ok) return waitForFile(result?.reason || t('读取失败，请重新打开文件。'));
          fileId = undefined;
          for (const field of secrets) if (result.values[field.key]) values[field.key] = result.values[field.key];
          return oauth ? authorize() : confirmTest();
        }, ['填好了', '已填好', '已保存', '填写好了', '保存好了', '我填好了', 'done'], true),
        action('reopen', '重新打开文件', async () => {
          const result = await files.reopen(fileId).catch(() => null);
          if (!flow.current()) return;
          if (!result?.ok) return openFile();
          waitForFile();
        }), edit,
      ]);
    }
    async function authorize() {
      flow.busy('请在官方页面完成授权，完成后会自动继续。', true);
      try {
        await plan.authorize(values);
        if (flow.current()) confirmTest();
      } catch (error) { failed(error, '授权未完成，请重试。', authorize); }
    }
    function testLabel(result) {
      if (plan.database === 'sqlite') return t('SQLite 文件已通过只读检查');
      if (plan.database) return t(result.authenticationTested ? '数据库连接和账号验证通过' : '数据库可达，未验证账号身份');
      return t(result.authenticationTested ? '身份验证通过' : '配置检查通过，尚未验证账号身份');
    }
    function confirmTest() {
      flow.ask(join(plan.name, t('现在测试连接吗？')), join(scope(),
        plan.database && t('仅执行只读探测，不查询业务记录，不验证写入权限。'),
        t('配置及凭据将提交至当前 Hub 和执行机进行测试，暂不保存。')), [
        action('probe', '测试连接', test, ['测试', '开始测试', 'test'], true), edit,
      ]);
    }
    async function test() {
      flow.busy('正在测试连接…', true);
      try {
        const result = await plan.probe(values);
        if (!flow.current()) return;
        const confirm = () => flow.ask(join(plan.name, testLabel(result)),
          join(scope(), plan.database && t('实际读写权限以使用时为准。'), t('确认后会保存到当前 Hub 并启用。')), [
            action('save', '确认启用', save, ['确认保存并启用', '保存并启用', 'enable'], true),
            action('tags', '编辑标签', () => editLabels(flow, tags, next => { tags = next; return confirm(); })), edit,
          ]);
        confirm();
      } catch (error) { failed(error, '测试未通过，请检查连接信息。', test); }
    }
    async function save() {
      flow.busy('正在保存并启用连接…');
      try {
        const result = await plan.save(values, tags);
        if (!flow.current()) return;
        flow.finish(t('已保存并启用') + ' ' + result.name, join(result.tagsSaved === false ?
          t('连接已保存，标签未保存，请更新 Hub 后重试。') : display(tags), plan.database ? testLabel(result) :
          !result.authenticationTested && t('尚未验证账号身份。'),
          !result.available && t('管理员尚未开放 mcp-tools，当前暂不可用。')));
      } catch (error) { failed(error, '未能确认保存结果，请重新核对。'); }
    }
    return load();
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
      ...(catalog.personal || []).filter(item => item.enabled).map(item => item.name)]);
    function next(status, note) {
      if (!flow.current()) return;
      const name = pending.find(item => !active.has(item));
      if (!name) return flow.finish(status, note);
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
