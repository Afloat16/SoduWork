/* Only the host can resolve a conversation artifact into installable bytes. */
(function (global) {
  'use strict';
  const t = text => global.SoduWorkI18n?.translateText?.(text) || text;
  const label = value => {
    if (typeof value !== 'string' || global.CreationCredentials?.contains(value)) return '';
    return value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 100);
  };
  const join = parts => parts.filter(Boolean).join(' · ');

  async function skillState(api, skill) {
    const catalog = await api.mySkills({ strict: true, deviceOnly: true, verifyName: skill.name });
    if (!Array.isArray(catalog?.skills)) throw Error('Invalid skill catalog');
    const existing = catalog.skills.find(row => row.name === skill.name);
    if (skill.builtIn || existing?.sourceKey === 'builtin' || existing?.builtIn) return { blocked: '不能覆盖内置技能' };
    if (!existing) return { key: 'new' };
    if (existing.scope !== 'personal') {
      if (!['company', 'local'].includes(existing.scope)) throw Error('Unknown skill scope');
      return { key: JSON.stringify([existing.scope, existing.checksum, existing.enabled]), scoped: true };
    }
    if (!existing.checksum) throw Error('Missing skill checksum');
    if (existing.checksum === skill.checksum && existing.installed !== false) return existing.enabled
      ? { installed: '已安装并启用' } : { blocked: '已安装（未启用）' };
    return { key: JSON.stringify([existing.checksum, existing.enabled]), previous: existing.checksum,
      disabled: !existing.enabled };
  }

  async function pluginState(bridge, manifest) {
    const catalog = await bridge.personalPlugins.list({ includeDisabled: true });
    if (catalog?.ok === false || !Array.isArray(catalog?.items)) throw Error('Invalid plugin catalog');
    let existing = catalog.items.find(row => row.key === manifest.key);
    if (!existing) return { key: 'new' };
    if (existing.builtIn || existing.sourceKind === 'builtin') return { blocked: '不能覆盖内置插件，请更换插件标识。' };
    // The compact catalog omits historical versions. Reusing an old number
    // would either reject the installation or silently switch versions.
    if (existing.pluginId && bridge.personalPlugins.get) {
      const detail = await bridge.personalPlugins.get(existing.pluginId);
      if (!detail?.ok || detail.plugin?.pluginId !== existing.pluginId || detail.plugin.key !== manifest.key ||
          !Array.isArray(detail.plugin.localVersions)) throw Error('Plugin details changed');
      existing = detail.plugin;
    }
    if (!existing.version || !existing.checksum) throw Error('Missing plugin version');
    if (existing.version === manifest.version || existing.localVersions?.some(row => row.version === manifest.version)) {
      return { blocked: '此插件版本已存在。修改内容后请提高版本号。', disabled: !existing.enabled };
    }
    return { key: JSON.stringify([existing.pluginId, existing.version, existing.checksum, existing.enabled]),
      previous: label(existing.version), disabled: !existing.enabled };
  }

  function pluginAccess(preview) {
    const cap = preview.capabilities || {}, manifest = preview.manifest;
    const resources = manifest.resources || cap.resources || [];
    const runtime = { files: '文件', terminal: '运行命令', browser: '浏览器' };
    const permissions = [t(cap.network ? '网络访问' : '无需网络访问'),
      ...(cap.runtime || []).map(key => Object.hasOwn(runtime, key) ? t(runtime[key]) : label(key)),
      ...(cap.skills || []).map(label), ...(cap.mcpServers || []).map(label), ...(cap.platforms || []).map(label)];
    return join([...permissions, resources.length && (t('随包资源') + ' × ' + resources.length),
      (cap.hasScript || resources.some(row => row.kind === 'script')) && t('包含脚本，安装时不会运行。')]);
  }

  function skillSummary(preview) {
    const skill = preview.skill;
    const scripts = skill.hasScripts || preview.checks?.some(row => row.key === 'scripts' && row.ok === false);
    return join([label(skill.name), 'SHA-256 ' + skill.checksum.slice(0, 12),
      t('文件') + ' × ' + Number(skill.fileCount || preview.files?.length || 0),
      scripts && t('包含脚本。安装时不会运行，使用时须有相应权限。')]);
  }

  // The host owns schema validation and versioned writes. Keep private answers
  // in this short-lived flow, never in the transcript, model or draft.
  const sensitive = text => global.CreationCredentials?.contains(text) ||
    /password|passwd|passphrase|token|secret|(?:private|access|api).?key|credential|auth|cookie|\b(?:account|user.?name|login|otp)\b|\b(?:bearer|basic)\s+\S+|(?:sk|pk|pat|ghp|glpat)-[\w-]{12,}|账号|帐号|登录名|密码|密钥|令牌|凭据|授权|验证码/i.test(text);
  function valid(field, value) {
    if (value == null || sensitive(JSON.stringify(value))) return false;
    if (field.type === 'boolean') return typeof value === 'boolean';
    if (field.type === 'number') return Number.isFinite(value) && (field.minimum == null || value >= field.minimum) &&
      (field.maximum == null || value <= field.maximum);
    const allowed = item => field.options?.some(option => option.value === item);
    if (field.type === 'multiselect') return Array.isArray(value) && value.length && value.length <= 50 && value.every(allowed);
    if (field.type === 'select') return allowed(value);
    if (typeof value !== 'string' || !value.trim() || value.length < (field.minLength || 0) ||
        value.length > (field.maxLength || 8000)) return false;
    if (field.type !== 'url') return field.type === 'text' || field.type === 'textarea';
    try {
      const url = new URL(value);
      return /^https?:$/.test(url.protocol) && !url.username && !url.password &&
        ![...url.searchParams.keys()].some(key => /^(?:key|code|sig|signature)$/i.test(key)) &&
        !sensitive(decodeURIComponent(url.href));
    } catch { return false; }
  }
  function setup(plugin, flow, api, current, prompt) {
    const fields = plugin.setup?.preferences;
    const done = detail => flow.finish(detail ? '插件已安装到本机。' : '', detail);
    if (plugin.setupConfigured || !fields?.length) return done('');
    if (!plugin.personal || plugin.builtIn || !plugin.enabled || !plugin.pluginId || !plugin.checksum ||
        !Array.isArray(fields) || fields.length > 40 || fields.some(f => !f?.key || !label(f.label) || f.sensitive ||
          sensitive([f.key, f.label, JSON.stringify(f.options || [])].join(' ')))) {
      return done('无法安全确认偏好，未保存设置。');
    }
    const config = Object.create(null);
    for (const field of fields) {
      const value = Object.hasOwn(plugin.setupConfig || {}, field.key) ? plugin.setupConfig[field.key] : field.default;
      if (valid(field, value)) config[field.key] = value;
    }
    const later = { id: 'later', label: '稍后配置', run: () => done('本次未保存偏好。') };
    const edit = { id: 'edit', label: '逐项修改', run: () => askField(0, true) };
    async function save() {
      flow.busy('正在保存…');
      try {
        const { pluginId, checksum } = plugin;
        const latest = await api.personalPlugin(pluginId);
        if (!current()) return;
        const item = latest?.plugin;
        if (!latest?.ok || item?.pluginId !== pluginId || item.checksum !== checksum || !item.enabled ||
            !item.personal || item.builtIn || item.setupConfigured ||
            JSON.stringify(item.setupConfig) !== JSON.stringify(plugin.setupConfig)) {
          return done('插件或偏好已变化，本次未保存。');
        }
        const result = await api.configurePersonalPlugin(pluginId, checksum, config);
        if (!current()) return;
        if (result?.ok && result.plugin?.pluginId === pluginId && result.plugin.checksum === checksum &&
            result.plugin.setupConfigured) return done('偏好已保存，插件未运行。');
      } catch { if (!current()) return; }
      prompt('未能确认偏好已保存。', '', [{ id: 'retry', label: '重试', run: save }, edit, later]);
    }
    function askField(index, editing, invalid = false) {
      while (!editing && index < fields.length && Object.hasOwn(config, fields[index].key)) index++;
      if (index === fields.length) {
        const names = fields.filter(f => Object.hasOwn(config, f.key)).map(f => label(f.label));
        if (!names.length) return later.run();
        if (new TextEncoder().encode(JSON.stringify(config)).length > 16000)
          return prompt('偏好内容过长，请缩短后再保存。', '', [edit, later]);
        return prompt('确认保存这些插件偏好？', join([...names, t('仅保存设置，不运行插件。')]),
          [{ id: 'save', label: '保存设置', primary: true, run: save }, edit, later]);
      }
      const field = fields[index], type = field.type, options = field.options || [];
      const next = () => askField(index + 1, editing);
      function accept(value) {
        if (!valid(field, value)) return askField(index, editing, true);
        config[field.key] = value;
        next();
      }
      const choices = [];
      if (type === 'boolean') choices.push({ id: 'yes', label: '是', run: () => accept(true) },
        { id: 'no', label: '否', run: () => accept(false) });
      const reuse = Object.hasOwn(config, field.key);
      if (reuse || !field.required) choices.push({ id: 'skip', label: reuse ? '沿用已有值' : '跳过', run: next });
      const detail = join([invalid && t('输入无效，请按要求重新填写。'), t('仅填写普通偏好，请勿提供账号或凭据。'),
        type === 'number' && (t('数字') + ' ' + [field.minimum ?? '−∞', field.maximum ?? '∞'].join(' … ')),
        type === 'select' && t('请回复选项编号。'),
        type === 'url' && 'http:// · https://', type === 'multiselect' && t('可多选，回复编号并用逗号分隔。'),
        ...options.map((option, i) => (i + 1) + '. ' + label(option.label))]);
      prompt((index + 1) + '/' + fields.length + ' ' + label(field.label), detail, choices, text => {
        const option = input => options[Number(input) - 1]?.value ??
          options.find(row => row.label === input || row.value === input)?.value;
        const input = text.trim();
        if (!input || sensitive(input)) return askField(index, editing, true);
        if (type === 'number') return accept(Number(input));
        if (type === 'select') return accept(option(input));
        if (type === 'multiselect') return accept([...new Set(input.split(/[,，、]/).map(value => option(value.trim())))]);
        accept(input);
      });
    }
    prompt('插件已安装到本机。', '现在配置使用偏好？默认值和已有设置会保留。',
      [{ id: 'setup', label: '继续配置', primary: true, run: () => askField(0, false) }, later]);
  }

  async function start(flow, { ref, target, revision, skill }) {
    const api = global.SoduWorkAPI, bridge = global.soduWorkAPI;
    const session = bridge?.conversationSession || bridge?.piSession;
    const owner = api.taskStorageKey('ops');
    const reviewSkill = global.SoduWorkCapabilities?.reviewSkillDraft;
    let disposed = false, step = 0;
    const current = () => !disposed && flow.current() && owner === api.taskStorageKey('ops');
    flow.onDispose(() => { disposed = true; });
    function stale() {
      if (current()) flow.finish('成果已变化，请重新打开最新草稿', '', false);
    }
    // Confirmation is single-use even when a click and a typed reply arrive together.
    function prompt(title, detail, choices, onText, review) {
      const token = ++step;
      const once = action => async value => {
        if (!current() || token !== step) return;
        step++;
        await action(value);
      };
      const actions = choices.map(choice => ({ ...choice, run: once(choice.run) }));
      const openReview = review && (cancel => skill
        ? reviewSkill(review, () => flow.choose(actions[0]), cancel)
        : global.SoduWorkCapabilities.reviewPluginDraft(review, useNow => flow.choose(actions[useNow ? 1 : 0]), cancel));
      flow.ask(title, detail, actions, onText && once(onText), undefined, openReview);
    }
    function ask(title, detail, id, action, run, aliases = [], review) {
      prompt(title, detail, [{ id, label: action, primary: true, aliases: aliases.flatMap(value => [value, t(value)]), run }],
        null, review);
    }
    function retry() {
      if (current()) ask('没有完成安装核对。', '请重新检查当前版本和安装状态。', 'retry', '重新检查', begin);
    }
    async function read() {
      const result = await session.pluginDraft(ref, target, revision);
      if (!current()) return;
      if (result?.ok !== true || (result.kind === 'skill') !== skill) return stale();
      const packet = skill ? result.skillPackage : result.body;
      if (!packet || skill && (!packet.base64 || !packet.name)) return stale();
      return packet;
    }
    async function begin() {
      if (!current()) return;
      flow.busy('正在核对本次对话的成果…');
      try {
        const packet = await read();
        if (!current() || !packet) return;
        await check(packet);
      } catch { retry(); }
    }
    async function verify(packet) {
      const next = await read();
      if (!current() || !next) return false;
      // Reauthorize the same revision and install only the bytes the user reviewed.
      if (skill ? next.name !== packet.name || next.base64 !== packet.base64 :
          JSON.stringify(next) !== JSON.stringify(packet)) {
        stale(); return false;
      }
      return true;
    }
    async function check(packet) {
      flow.busy('正在预检…');
      try {
        if (!current()) return;
        const file = skill && new File([Uint8Array.from(atob(packet.base64), c => c.charCodeAt(0))],
          packet.name, { type: 'application/zip' });
        const preview = await (skill ? api.preflightMySkill(file) : api.preflightPluginDraft(packet));
        if (!current()) return;
        const info = skill ? preview?.skill : preview?.manifest;
        // A negative script check is treated as an advisory on an otherwise valid skill.
        if (preview?.ok !== true || !info?.name || (skill ? !info.checksum : !info.key || !info.version) ||
            preview.checks?.some(row => row.ok === false && !(skill && row.key === 'scripts'))) {
          flow.finish('预检未通过，请在本对话中修改后重试。', '', false);
          return;
        }
        const state = () => skill ? skillState(api, info) : pluginState(bridge, info);
        const status = await state();
        if (current()) review({ packet, file, preview, state }, status);
      } catch { retry(); }
    }
    async function confirmInstalled(candidate) {
      if (!current()) return;
      // A read-only review can outlive the installed version on another device.
      flow.busy('正在检查安装状态…');
      try {
        const latest = await candidate.state();
        if (!current()) return;
        if (latest.installed) return flow.finish(latest.installed, '');
        flow.finish('安装状态已变化，请再次确认。', '', false);
      } catch { retry(); }
    }
    function review(candidate, status, changed = false) {
      const modalSkill = skill && reviewSkill && { file: candidate.file, preview: candidate.preview, current };
      if (status.blocked || status.installed) {
        const caption = status.blocked || status.installed;
        if (!modalSkill) return flow.finish(caption, status.disabled ? '已安装（未启用）' : '', !!status.installed);
        return flow.ask(caption, '', [], null, undefined, cancel =>
          reviewSkill({ ...modalSkill, label: caption, warning: caption }, null,
            status.installed ? () => confirmInstalled(candidate) : cancel));
      }
      const replace = !!status.previous;
      const warning = join([changed && t('安装状态已变化，请再次确认。'),
        status.scoped && t('其他范围有同名技能。本次仅安装个人版本。'),
        replace && (t('将替换当前版本') + ' ' + (skill ? status.previous.slice(0, 12) : status.previous)),
        status.disabled && t('当前已停用，替换后将启用。')]);
      const alias = replace ? '确认替换并启用' : '确认安装';
      if (skill) {
        const action = replace ? '替换并启用' : '安装并启用';
        return ask('确认安装并启用此技能？', join([skillSummary(candidate.preview), warning]),
          replace ? 'replace' : 'install', action, () => commit(candidate, status), [alias],
          modalSkill && { ...modalSkill, label: action, warning });
      }
      const { preview } = candidate, { manifest } = preview;
      const access = pluginAccess(preview);
      const detail = join([label(manifest.name), label(manifest.key), 'v' + label(manifest.version), access, warning]);
      const modal = global.SoduWorkCapabilities?.reviewPluginDraft && { preview, access, warning, replace };
      if (!modal) flow.compact?.();
      prompt('确认安装此插件？', detail, [
        { id: replace ? 'replace' : 'install', label: replace ? '替换并启用' : '仅安装',
          aliases: [alias, t(alias)], run: () => commit(candidate, status) },
        { id: 'use', label: manifest.template === 'app' ? '安装并打开' : '安装并试用',
          primary: true, run: () => commit(candidate, status, true) },
      ], null, modal);
    }
    async function commit(candidate, previous, useNow = false) {
      flow.busy('正在检查安装状态…');
      let result;
      try {
        if (!await verify(candidate.packet) || !current()) return;
        const status = await candidate.state();
        if (!current()) return;
        if (status.key !== previous.key) return review(candidate, status, true);
        flow.busy('正在安装…');
        result = await (skill ? api.importMySkill(candidate.file, candidate.preview.skill.checksum, status.previous) : api.createPluginDraft(candidate.packet));
      } catch { retry(); return; }
      if (!current()) return;
      // A saved application can fail its separate initialization after the commit.
      if (!skill && result?.installed && result.ok === false) {
        flow.finish('已安装，但初始化未完成。', '请勿重复安装。');
        return;
      }
      if (result?.ok !== true) return retry();
      const expected = skill ? candidate.preview.skill : candidate.preview.manifest;
      if (skill ? result.enabled !== true || result.skill?.checksum !== expected.checksum || result.skill?.name !== expected.name :
          result.plugin?.key !== expected.key || result.plugin?.version !== expected.version) {
        flow.finish('请重新检查当前版本和安装状态。', '', false);
        return;
      }
      if (skill) return flow.finish('', '');
      if (useNow) {
        // The normal launch path handles preferences, platform connections and MCP.
        // Complete the originating chat before navigating. A launch failure must never retry the write.
        flow.finish('', '');
        if (owner !== api.taskStorageKey('ops')) return;
        try {
          if (!result.plugin.pluginId || result.plugin.enabled === false ||
              (expected.template === 'app') !== (result.plugin.template === 'app')) throw Error();
          await global.SoduWorkCapabilities.tryPlugin(result.plugin);
        } catch {
          if (owner === api.taskStorageKey('ops')) global.petSay?.(t(expected.template === 'app'
            ? '即用已安装，暂时无法打开' : '插件已安装，暂时无法开始试用'));
        }
        return;
      }
      flow.installed?.(result.plugin);
      setup(result.plugin, flow, api, current, prompt);
    }
    if (!current()) return;
    if (!ref || !target || typeof revision !== 'string' || !revision || typeof skill !== 'boolean') return stale();
    await begin();
  }

  global.SoduWorkPackageChat = Object.freeze({ start });
})(window);
