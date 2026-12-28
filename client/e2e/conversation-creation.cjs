'use strict';

// Exercise the full desktop layout and built-in catalog without a model or a real account.
const electron = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
if (typeof electron === 'string') {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-creator-'));
  try {
    const run = require('node:child_process').spawnSync(electron, [__filename, profile, process.argv[2] || ''],
      { env, stdio: 'inherit', timeout: 90000, windowsHide: true });
    process.exitCode = run.status ?? 1;
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
} else {
  const { app, BrowserWindow, session, net } = electron;
  app.setPath('userData', process.argv[2]);
  app.disableHardwareAcceleration();
  const dir = path.join(__dirname, '..'), out = process.argv[3] || process.argv[2];
  const read = file => fs.readFileSync(path.join(dir, file), 'utf8');
  const desk = path.join(dir, 'desk.html');
  const creators = {
    plugin: { pluginId: 'local:plugin-builder', name: '插件开发助手' },
    skill: { pluginId: 'local:skill-studio', name: 'Skill 创建与优化' },
    connector: { pluginId: 'local:mcp-studio', name: '连接器快速配置' },
  };
  function configure(items, connectors, orders, projects, legacy) {
    const api = window.soduWorkAPI.conversationSession;
    const recommended = { pluginId: 'fixture-weekly', name: '周报工具', enabled: true, template: 'app',
      ui: { contributions: [{ slot: 'workspace.navigation' }] } };
    window.fixtureData.pluginCatalog = { items: [...items, recommended] };
    window.fixtureData.composeRecommendations = { items: [{ targetId: recommended.pluginId, surface: 'compose', kind: 'app' }] };
    window.fixtureData.capabilityCatalog.mcpTemplates = connectors.map(item => ({
      key: 'connector-' + item.id, name: item.name, configurable: true, setup: item.setup, connectionFields: item.fields, tools: item.tools,
      category: item.category, trust: 'reviewed',
      template: { type: 'stdio', command: 'soduwork-connector', args: [item.id] },
    }));
    const account = window.fixtureData.myMcpServers = { personal: [], company: [], enabledCompany: [] };
    if (legacy) {
      // Older Hubs supplied fields but no setup declaration or loopback TLS override.
      const pg = fixtureData.capabilityCatalog.mcpTemplates.find(item => item.key === 'connector-postgres');
      delete pg.setup;
      pg.connectionFields = pg.connectionFields.filter(field => field.key !== 'LOCAL_TLS');
      account.personal.push(legacy.connection);
      if (legacy.seed) {
        localStorage.setItem('soduwork.creator.v1:' + SoduWorkAPI.taskStorageKey('ops'), JSON.stringify([
          ['thread', { kind: 'skill', operation: 'improve', assetId: 'weekly-summary' }],
          ['other', { kind: 'plugin', operation: 'create' }],
        ]));
        localStorage.setItem('soduwork.conversation-drafts.v1', JSON.stringify([
          { key: 'thread', text: '保留每周的重点事项', updatedAt: Date.now() },
        ]));
      }
    }
    const binding = { id: 'managed:inventory', label: '库存服务', actor: 'user', environment: 'test' };
    const service = { ...binding, managed: true, available: true, transport: 'mcpHttp', url: 'https://inventory.invalid/mcp',
      revision: '4'.repeat(64), flow: 'personalKey', tools: ['list_inventory'], scopes: [] };
    account.managedBindings = [binding];
    const providers = [service];
    const project = { id: 'managed:projects', label: '项目查询', actor: 'user', environment: 'test' };
    const projectLogin = { ...project, managed: true, available: true, transport: 'mcpHttp', url: 'https://projects.invalid/mcp',
      flow: 'authorizationCodePkce', tools: ['list_projects'], scopes: ['projects.read'], revision: '7'.repeat(64),
      authorizationUrl: 'https://login.invalid/authorize', redirectUri: 'https://hub.invalid/callback',
      resource: 'https://projects.invalid/mcp', clientId: 'project-reader', credentialHeaders: ['Authorization', 'X-MCP-Key'] };
    const credential = crypto.randomUUID();
    let requestedKey, personalProvider, databaseAttempts = 0;
    const calls = [];
    window.mailTest = {
      calls,
      remembered: [],
      leaked: except => JSON.stringify([submitted, fixtureCalls, document.body.innerText, localStorage, sessionStorage,
        [...document.querySelectorAll('input,textarea')].filter(input => input !== except).map(input => input.value)]).includes(credential),
      mysqlPaste() {
        requestedKey = 'MYSQL_PASSWORD';
        return ['连接「MySQL」', '192.0.2.17:3317', 'username: sample_paste_user', 'password: ' + credential].join('\n');
      },
      mysqlPrefilled() {
        const input = document.querySelector('[data-creation-dialogue] [data-creation-field=MYSQL_PASSWORD]');
        this.lastField = input;
        return input?.type === 'password' && input.autocomplete === 'new-password' &&
          input.value === credential && !input.hasAttribute('value') && !this.leaked(input);
      },
      fill() {
        const input = document.querySelector('[data-creation-dialogue] input[type=password]');
        if (!input || input.autocomplete !== 'new-password' || input.value) throw Error('Expected a blank, masked field');
        requestedKey = input.dataset.creationField;
        this.lastField = input;
        input.value = credential;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return requestedKey;
      },
    };
    // Bypass the generic fixture recorder, which otherwise records every API argument.
    const matchesJdbc = env => env.PG_HOST === 'ledger.example.invalid' && env.PG_PORT === '55432' &&
      env.PG_DATABASE === 'reporting_sample' && env.PG_USER === 'report_reader';
    const record = (op, spec) => calls.push({ op, target: spec.approvedTarget, id: spec.id,
      ...(spec.templateKey === 'connector-postgres' && { matchesJdbc: matchesJdbc(spec.env) }),
      ...(spec.templateKey === 'connector-mysql' && {
        scoped: spec.env.DATA_WRITE_SCOPE === 'private_orders' && spec.env.SCHEMA_WRITE_SCOPE === 'private_drafts',
        matchesPaste: spec.env.MYSQL_HOST === '192.0.2.17' && spec.env.MYSQL_PORT === '3317' &&
          spec.env.MYSQL_USER === 'sample_paste_user' && spec.env.MYSQL_DATABASE === 'paste_fixture_db',
      }),
      ...(spec.env?.DISABLE_TLS !== undefined && { disableTls: spec.env.DISABLE_TLS }),
      ...(spec.env?.REDIS_TLS !== undefined && { redisTls: spec.env.REDIS_TLS }),
      correctValue: (spec.env?.[requestedKey] || spec.headers?.[requestedKey]) === credential, writes: spec.env?.ALLOW_WRITES, tools: spec.enabledTools });
    Object.assign(window.SoduWorkAPI, {
      async connectorOAuthProviders() { return { providers: structuredClone(providers), selfService: !!mailTest.personal }; },
      async discoverConnectorOAuth(request) {
        calls.push({ op: 'discover' });
        if (mailTest.privateBlocked) {
          mailTest.privateBlocked = false;
          throw Object.assign(Error('raw-error-fixture'), { code: 'CONNECTOR_PRIVATE_ENDPOINT' });
        }
        if (request.url === 'https://intranet.invalid/api/mcp' && (!request.header || request.header === 'X-MCP-Key')) {
          return { ...projectLogin, clientId: '', mode: 'register', issuer: 'https://login.invalid', resource: request.url };
        }
        if (request.url !== 'https://catalog.invalid/mcp' || JSON.stringify(request).includes(credential)) throw Error();
        if (!request.website) return { mode: 'issuer', redirectUri: projectLogin.redirectUri };
        if (request.website !== 'https://catalog.invalid/login') throw Error();
        if (request.clientId && !request.scopes.length) return {
          mode: 'scope', issuer: 'https://login.invalid', scopeOptions: ['projects.read', 'projects.write'],
        };
        if (request.clientId && request.scopes.join(' ') !== 'projects.read') throw Error();
        return { ...projectLogin, mode: request.clientId ? 'registered' : 'client',
          issuer: 'https://login.invalid', resource: request.url };
      },
      async reviewConnectorOAuth(ref) {
        if (ref !== 'personal-grant') throw Error();
        calls.push({ op: 'review' });
        return { provider: personalProvider, tools: ['list_projects'] };
      },
      async startConnectorOAuth(provider, id, data) {
        if (provider.startsWith('managed:self-')) {
          if (data.key !== credential || data.personal.header !== 'X-MCP-Key') throw Error();
          if (data.register) {
            calls.push({ op: 'registration-denied' });
            throw Error('provider-denied-fixture');
          }
          personalProvider = provider;
          calls.push({ op: 'authorize', id });
          const url = new URL(projectLogin.authorizationUrl);
          url.search = new URLSearchParams({ state: 'self-attempt.fixture', code_challenge_method: 'S256',
            code_challenge: 'a'.repeat(43), client_id: projectLogin.clientId, response_type: 'code',
            scope: projectLogin.scopes.join(' '), resource: data.personal.url, redirect_uri: projectLogin.redirectUri });
          return { attemptId: 'self-attempt', authorizationUrl: url.href };
        }
        if (provider === project.id) {
          if (data.revision !== projectLogin.revision || Object.keys(data).length !== 1) throw Error('Invalid login request');
          calls.push({ op: 'authorize', id });
          const url = new URL(projectLogin.authorizationUrl);
          url.search = new URLSearchParams({ state: 'project-attempt.fixture', code_challenge_method: 'S256',
            code_challenge: 'a'.repeat(43), client_id: projectLogin.clientId, response_type: 'code',
            scope: projectLogin.scopes.join(' '), resource: projectLogin.resource, redirect_uri: projectLogin.redirectUri });
          return { attemptId: 'project-attempt', authorizationUrl: url.href };
        }
        if (provider !== binding.id || data.revision !== service.revision || data.key !== credential) throw Error('Wrong key');
        calls.push({ op: 'authorize', id });
        return { attemptId: 'inventory-attempt', state: 'connected' };
      },
      async connectorOAuthStatus(id) {
        if (id === 'self-attempt') return { state: 'connected', oauth: { provider: personalProvider, connectionId: 'personal-grant' } };
        if (id === 'project-attempt') {
          const previousConnectionId = account.personal.find(row => row.templateKey === project.id)?.oauth.connectionId;
          return { state: 'connected', previousConnectionId, oauth: {
            provider: project.id, connectionId: previousConnectionId ? 'project-renewed' : 'project-grant',
          } };
        }
        if (id !== 'inventory-attempt') throw Error('Wrong attempt');
        return { state: 'connected', oauth: { provider: binding.id, connectionId: 'inventory-reference' } };
      },
      async cancelConnectorOAuth() { return { ok: true }; },
      async preflightMyMcpServer(spec) {
        record('preflight', spec);
        return { ok: true, target: spec.approvedTarget };
      },
      async probeMyMcpServer(spec) {
        record('probe', spec);
        if (legacy && spec.id === legacy.connection.id) {
          if (JSON.stringify(spec) !== JSON.stringify(legacy.connection)) throw Error('Existing connection was altered');
          return { ok: true, connectionState: 'verified', authenticationTested: true, connectivityTested: true,
            target: 'connector-postgres' };
        }
        if (spec.templateKey && spec.templateKey === personalProvider) {
          if (spec.enabledTools.join() !== 'list_projects' || JSON.stringify(spec).includes(credential)) throw Error();
          return { ok: true, connectionState: 'verified', authenticationTested: true, target: spec.url };
        }
        if (spec.templateKey === project.id) {
          if (!['project-grant', 'project-renewed'].includes(spec.oauth?.connectionId) || spec.url !== projectLogin.url ||
              spec.enabledTools.join() !== 'list_projects' || Object.keys(spec.headers).length) throw Error('Unexpected project scope');
          return { ok: true, connectionState: 'verified', authenticationTested: true, target: projectLogin.url };
        }
        if (spec.templateKey === binding.id) {
          if (spec.oauth?.connectionId !== 'inventory-reference' || spec.url !== service.url ||
              spec.enabledTools.join() !== 'list_inventory' || JSON.stringify(spec).includes(credential))
            throw Error('Invalid managed connector');
          return { ok: true, connectionState: 'configured', authenticationTested: false, connectivityTested: true };
        }
        if (spec.templateKey === 'connector-sampledb') {
          const env = spec.env;
          if (env.SAMPLE_ENDPOINT !== 'ledger.invalid' || env.SAMPLE_PORT !== '4700' || env.SAMPLE_DB !== 'reports' ||
              env.SAMPLE_LOGIN !== 'viewer' || env.SAMPLE_PASS !== credential || env.SAMPLE_SECURE !== 'true' ||
              spec.enabledTools.join() !== 'list_entries') throw Error('Unexpected catalog adapter request');
          return { ok: true, connectionState: 'verified', authenticationTested: true, target: spec.approvedTarget };
        }
        if (['connector-redis', 'connector-mysql'].includes(spec.templateKey))
          return { ok: true, connectionState: 'verified', authenticationTested: true, target: spec.approvedTarget };
        if (spec.templateKey === 'connector-mongodb') {
          const env = spec.env;
          if (env.MONGO_AUTH_DB === 'admin') return { ok: false, connectionState: 'needs_auth' };
          if (env.MONGO_HOST !== 'mongo.example.invalid' || env.MONGO_PORT !== '27018' || env.MONGO_DATABASE !== 'mydb' ||
              env.MONGO_USER !== 'reader' || env.MONGO_PASSWORD !== credential || env.MONGO_AUTH_DB !== 'mydb' ||
              env.MONGO_SRV !== 'false' || env.DISABLE_TLS !== 'false' || env.ALLOW_WRITES !== 'false' ||
              spec.enabledTools.includes('insert_document')) throw Error('Wrong MongoDB request');
          return { ok: true, connectionState: 'verified', connectivityTested: true, authenticationTested: true,
            target: spec.approvedTarget };
        }
        if (spec.templateKey === 'connector-postgres') {
          if (spec.env.PG_PASSWORD !== credential ||
              spec.env.ALLOW_WRITES !== 'false' || spec.enabledTools.includes('insert_row')) throw Error('Wrong database request');
          if (matchesJdbc(spec.env)) {
            // This endpoint refuses TLS. Only an explicit change and a new probe may succeed.
            if (spec.env.DISABLE_TLS !== 'true') return { ok: false, connectionState: 'error', error: credential };
          } else {
            if (spec.env.PG_PORT !== '5432' || spec.env.DISABLE_TLS !== 'false') throw Error('Wrong database settings');
            databaseAttempts++;
            if (databaseAttempts === 1) return { ok: true, connectionState: 'configured', authenticationTested: false };
            if (databaseAttempts === 2) return { ok: false, connectionState: 'needs_auth', error: credential };
            if (databaseAttempts === 3 && (spec.env.PG_DATABASE !== 'sample_corrected' ||
                spec.env.PG_HOST !== 'db.example.invalid' || spec.env.PG_USER !== 'reader')) throw Error('Wrong corrected fields');
          }
          return { ok: true, connectionState: 'verified', connectivityTested: true, authenticationTested: true,
            target: spec.approvedTarget };
        }
        return { ok: true, authenticationTested: true, target: spec.approvedTarget };
      },
      async saveMyMcpServer(spec, previous) {
        record('save', spec);
        if (spec.templateKey === binding.id && JSON.stringify(spec).includes(credential)) throw Error('Key in connector');
        if (spec.templateKey === project.id || spec.templateKey === binding.id) {
          const at = account.personal.findIndex(row => row.id === spec.id);
          if (at < 0) account.personal.push({ ...structuredClone(spec), description: 'Custom',
            startupTimeoutSeconds: 20, toolTimeoutSeconds: 90 });
          else {
            if (JSON.stringify(account.personal[at]) !== JSON.stringify(previous)) throw Error('Wrong renewal target');
            account.personal[at] = structuredClone(spec);
          }
        } else account.personal.push({ name: spec.name, id: spec.id, enabled: spec.enabled, templateKey: spec.templateKey, tags: spec.tags, oauth: spec.oauth });
        return { ok: true, ...account };
      },
    });
    window.fixtureData.myModels = { usable: [{ name: 'test-model', label: 'Test model' }], defaultModel: 'test-model' };
    const accessControl = { supported: true, modes: ['standard', 'readonly', 'full'], schema: 'soduwork.access-policy/v1' };
    const runtimes = [{ id: 'pi', displayName: 'Pi', modelMode: 'managed', accessControl }];
    api.runtimes = async () => ({ ok: true, runtimes, availableRuntimes: runtimes, missing: [] });
    api.probe = async () => ({ ok: true, accessControl });
    window.submitted = legacy?.history || [];
    const snapshot = () => ({ status: 'idle', activePlugins: submitted.at(-1)?.plugins.map(p => p.pluginId) || [],
      messages: submitted.flatMap(turn => {
        const reply = turn.text.includes('Gmail') ? '请确认希望授予 Gmail 的访问权限。' : 'OK';
        return [{ role: 'user', text: turn.text, plugins: turn.plugins, attachments: turn.fileNames,
          submissionId: turn.submissionId, sentAt: turn.sentAt },
          { role: 'assistant', done: true, text: reply, blocks: [{ kind: 'text', text: reply, done: true }] }];
      }) });
    api.open = async () => ({ ok: true, ref: 'local', sessionId: 'thread', adapterId: 'pi', accessControl,
      model: { name: 'test-model', id: 'test-model' }, snapshot: snapshot() });
    api.snapshot = async () => ({ ok: true, snapshot: snapshot() });
    api.rememberConnector = async (...args) => {
      mailTest.remembered.push(args);
      return { ok: true };
    };
    api.send = async (ref, text, files, turn) => {
      submitted.push({ ref, text, ...turn, fileNames: files.map(file => file.name) });
      return { ok: true, accepted: true, snapshot: snapshot() };
    };
    api.startFirstSend = async request => {
      const serialized = JSON.stringify(request);
      if (serialized.includes(credential) || /first-db[.]invalid|first_reader|first_schema|catalog[.]invalid|192[.]0[.]2[.]17|sample_paste_user/.test(serialized))
        throw Error('First-send metadata contained connection settings');
      submitted.push({ text: request.text, ...request.turn });
      return { ok: true, row: { intentId: request.intentId, title: request.text, status: 'opening' } };
    };
    api.waitFirstSend = async intentId => ({ ok: true, row: { intentId, sessionId: 'thread', status: 'accepted' } });
    api.attachFirstSend = api.open;

    // Publish the same indexed artifact and validation events as a local runner.
    // Keep synthetic package bytes out of the generic API argument recorder.
    const listeners = new Set(), artifacts = [], operations = [];
    const marker = crypto.randomUUID(), bytes = btoa(marker);
    const plugin = { key: 'weekly-report', name: '周报整理', version: '1.0.0', instructions: marker };
    const installed = { pluginId: 'local:weekly-report', key: plugin.key, version: plugin.version,
      enabled: true, personal: true, checksum: '5'.repeat(64), setupConfigured: false,
      setup: { preferences: [{ key: 'region', label: '业务区域', type: 'text', required: true }] },
      dependencyReadiness: { requiredMcp: ['Orders'] },
      capabilities: { resources: [{ kind: 'reference', path: 'references/connections/Orders.mcp.json' }] } };
    const catalog = window.soduWorkAPI.personalPlugins;
    const originalList = catalog.list.bind(catalog);
    catalog.list = async options => options?.versionChecksumsOnly
      ? { ok: true, items: operations.includes('plugin-install') ? [{ checksum: installed.checksum }] : [] }
      : originalList(options);
    window.soduWorkAPI.personalPlugins.connectionDraft = async (id, checksum, name) =>
      id === installed.pluginId && checksum === installed.checksum && name === 'Orders'
        ? { ok: true, name, text: orders.text } : { ok: false };
    const skillFiles = { 'SKILL.md': '# Weekly summary\nSummarize the completed work.', 'scripts/summary.py': '# Example script' };
    const skill = { name: 'weekly-summary', checksum: 'c'.repeat(64),
      fileCount: Object.keys(skillFiles).length, unpackedBytes: Object.values(skillFiles).join('').length };
    api.onEvent = listener => { listeners.add(listener); return () => listeners.delete(listener); };
    window.connectorWait = {
      answers: [],
      fire(pendingUi) {
        for (const listener of listeners) listener({ ref: 'local', kind: 'changed',
          snapshot: { ...snapshot(), pendingUi, status: pendingUi ? 'waiting-user' : 'idle' } });
      },
      listen() {
        api.answerUi = async (ref, value) => {
          if (ref !== 'local') throw Error('wrong session');
          connectorWait.answers.push(value);
          return { ok: true };
        };
      },
      google() {
        this.listen();
        const { probeMyMcpServer, saveMyMcpServer } = window.SoduWorkAPI;
        this.restoreDatabase = () => Object.assign(window.SoduWorkAPI, { probeMyMcpServer, saveMyMcpServer });
        const profiles = { 'google-drive': ['https://www.googleapis.com/auth/drive.readonly'],
          gmail: ['openid', 'https://www.googleapis.com/auth/gmail.readonly'] };
        let provider;
        window.soduWorkAPI.openExternal = async url => new URL(url).hostname === 'accounts.google.com';
        Object.assign(window.SoduWorkAPI, {
          connectorOAuthProviders: async () => ({ providers: Object.entries(profiles).map(([id, scopes]) => ({
            id, tokenField: 'GOOGLE_ACCESS_TOKEN', available: true, label: id, scopes, readOnly: true,
            redirectUri: 'https://hub.example.com/api/v1/mcp-servers/oauth/callback' })) }),
          startConnectorOAuth: async id => {
            provider = id;
            const params = new URLSearchParams({ client_id: 'fixture', response_type: 'code', state: 'attempt.nonce',
              redirect_uri: 'https://hub.example.com/api/v1/mcp-servers/oauth/callback',
              code_challenge: 'c'.repeat(43), code_challenge_method: 'S256', scope: profiles[id].join(' ') });
            return { attemptId: 'attempt', authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?' + params };
          },
          connectorOAuthStatus: async () => ({ state: 'connected', oauth: { provider, connectionId: 'binding' } }),
          probeMyMcpServer: async spec => ({ ok: spec.oauth?.connectionId === 'binding', authenticationTested: true,
            connectionState: 'verified', target: spec.approvedTarget }),
          saveMyMcpServer: async spec => {
            if (spec.oauth?.provider !== provider || spec.env.ALLOW_WRITES !== 'false' || spec.env.GOOGLE_ACCESS_TOKEN ||
                spec.enabledTools.some(tool => ['upload_file', 'send_message'].includes(tool))) throw Error('invalid read grant');
            const { id, name, templateKey, tags, enabled, oauth } = spec;
            account.personal.push({ id, name, templateKey, tags, enabled, oauth });
            return { ok: true, ...account };
          },
        });
      },
    };
    api.outputs = async () => ({ ok: true, artifacts: structuredClone(artifacts) });
    api.connectorDraft = async (ref, target, revision) => {
      const item = artifacts.find(row => row.artifactId === target);
      if (ref !== 'local' || !item?.connectorDraft || item.versionHash !== revision) return { ok: false };
      operations.push('connector-read');
      const draft = item.turnId === 'turn:projects' ? projects : orders;
      return { ok: true, name: item.connectorDraft.name, text: draft.text, authHint: draft.summary.authHint };
    };
    api.pluginDraft = async (ref, target, revision) => {
      const item = artifacts.find(row => row.artifactId === target);
      if (ref !== 'local' || item?.pluginRevision !== revision || item?.pluginValidation.state !== 'ready')
        return { ok: false };
      operations.push(item.skillPackage ? 'skill-read' : 'plugin-read');
      return item.skillPackage ? { ok: true, kind: 'skill', skillPackage: { name: item.name, base64: bytes } }
        : { ok: true, body: structuredClone(plugin) };
    };
    const assertSkill = async file => {
      if (file.name !== 'weekly-summary.skill' || await file.text() !== marker) throw Error('Wrong skill payload');
    };
    const mySkills = window.SoduWorkAPI.mySkills.bind(window.SoduWorkAPI);
    Object.assign(window.SoduWorkAPI, {
      async mySkills(options) {
        if (options?.deviceOnly && options.verifyName === skill.name)
          return { skills: operations.includes('skill-install') ? [{ ...skill, scope: 'personal', enabled: true }] : [] };
        return mySkills(options);
      },
      async preflightPluginDraft(body) {
        if (body.instructions !== marker) throw Error('Wrong plugin payload');
        operations.push('plugin-preview');
        return { ok: true, manifest: body, capabilities: { runtime: ['files'], network: true } };
      },
      async createPluginDraft(body) {
        if (body.instructions !== marker) throw Error('Wrong plugin payload');
        operations.push('plugin-install');
        if (installed.template) fixtureData.pluginCatalog.items.push(structuredClone(installed));
        window.dispatchEvent(new CustomEvent('soduwork:plugins-changed', { detail: { pluginId: installed.pluginId } }));
        return { ok: true, plugin: structuredClone(installed) };
      },
      async personalPlugin(id) {
        return { ok: id === installed.pluginId, plugin: structuredClone(installed) };
      },
      async configurePersonalPlugin(id, checksum, config) {
        if (id !== installed.pluginId || checksum !== installed.checksum || config.region !== 'sample-region') throw Error();
        installed.setupConfigured = true;
        return { ok: true, plugin: structuredClone(installed) };
      },
      async preflightMySkill(file) {
        operations.push('skill-check');
        await assertSkill(file);
        return { ok: true, skill, checks: [{ key: 'scripts', ok: false, label: '包含脚本' }],
          files: Object.keys(skillFiles).map(path => ({ path, kind: 'text' })) };
      },
      async previewSkillContent(file, path, offset) {
        operations.push('skill-preview');
        await assertSkill(file);
        const text = skillFiles[path];
        if (!text || offset !== 0) throw Error('Wrong skill preview');
        return { kind: 'text', text, totalCharacters: text.length, nextOffset: null };
      },
      async importMySkill(file) {
        await assertSkill(file);
        operations.push('skill-install');
        window.dispatchEvent(new CustomEvent('soduwork:skills-changed'));
        return { ok: true, skill, enabled: true };
      },
    });
    window.packageTest = {
      operations,
      opened: [],
      simplePlugin(template, creator) {
        // The previous connector scenario used this same synthetic thread.
        localStorage.removeItem('soduwork.creator.v1:' + SoduWorkAPI.taskStorageKey('ops'));
        submitted.push({ text: '整理周报', submissionId: 'weekly', sentAt: Date.now() - 1000,
          plugins: template === 'app' ? [] : [creator] });
        plugin.template = template;
        Object.assign(installed, { template, name: plugin.name, setup: {}, dependencyReadiness: {}, capabilities: {} });
        if (template === 'method') installed.inputs = [{ key: 'week', type: 'text', label: '统计周期', required: true }];
        if (template === 'app') installed.ui = { contributions: [
          { id: 'weekly', slot: 'workspace.navigation', source: { type: 'package', entry: 'ui/index.html' } },
        ] };
        window.soduWorkAPI.workPreview.showDetached = async request => {
          this.opened.push(request.package);
          return { ok: true, tabId: request.tabId };
        };
      },
      publishProjectPolicy() {
        providers.push(projectLogin);
        account.managedBindings.push(project);
        window.soduWorkAPI.openExternal = async url => {
          calls.push({ op: 'browser' });
          return url.split('?')[0] === projectLogin.authorizationUrl;
        };
      },
      publishConnection(name = 'orders') {
        // Only the latest Studio turn is actionable in the desktop archive.
        for (const item of artifacts) delete item.connectorDraft;
        const isProject = name === 'projects';
        const versionId = (isProject ? '6' : '3').repeat(64);
        artifacts.push({ artifactId: 'version:' + versionId, versionId, versionHash: (isProject ? '8' : '4').repeat(64),
          primary: !isProject,
          archivedReadOnly: true, name: 'mcp-config.json', relative: 'outputs/connector-v1/mcp-config.json',
          turnId: 'turn:' + name, userMessageIndex: snapshot().messages.length - 2,
          connectorDraft: (isProject ? projects : orders).summary,
          at: submitted.at(-1).sentAt + 1 });
        for (const listener of listeners) listener({ ref: 'local', kind: 'settled', snapshot: snapshot() });
      },
      leaked() {
        const text = JSON.stringify([submitted, fixtureCalls, document.body.innerText, localStorage, sessionStorage,
          [...document.querySelectorAll('input,textarea')].map(input => input.value)]);
        return text.includes(marker) || text.includes(bytes) || text.includes('sample-region');
      },
      publish(kind, ready) {
        const isSkill = kind === 'skill';
        const file = isSkill ? 'weekly-summary.skill' : 'soduwork-plugin-draft.json';
        if (!ready) artifacts.push({ artifactId: 'art_' + kind, relative: 'outputs/' + file, name: file,
          pluginDraft: true, skillPackage: isSkill, pluginName: isSkill ? skill.name : plugin.name,
          pluginIdentity: kind + ':weekly', pluginRevision: (isSkill ? 'd' : 'e').repeat(64),
          at: submitted.at(-1).sentAt + 1 });
        artifacts.at(-1).pluginValidation = { state: ready ? 'ready' : 'pending' };
        if (ready) artifacts.at(-1).pluginValidation.checksum = isSkill ? skill.checksum : installed.checksum;
        for (const listener of listeners) listener({ ref: 'local', kind: ready ? 'plugin-validation' : 'settled',
          snapshot: snapshot() });
      },
    };
  }
  let win, upgrade = null;
  const js = code => win.webContents.executeJavaScript(code, true);
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(code) {
    for (let i = 0; i < 180; i++) { if (await js('Boolean(' + code + ')')) return; await delay(40); }
    throw Error('Timed out waiting for ' + code);
  }
  async function click(selector) {
    const node = 'document.querySelector(' + JSON.stringify(selector) + ')';
    await until(node + '?.checkVisibility() && !' + node + '.disabled');
    await js(node + '.click()');
  }
  async function capture(name) {
    await delay(150);
    fs.writeFileSync(path.join(out, name + '.png'), (await win.webContents.capturePage()).toPNG());
  }
  async function type(selector, text) {
    await js('document.querySelector(' + JSON.stringify(selector) + ').focus()');
    await win.webContents.insertText(text);
  }
  async function expectChip(host, kind) {
    const selector = JSON.stringify(host + ' .nplugin-chip > span');
    await until('document.querySelector(' + selector + ')?.textContent === ' + JSON.stringify(creators[kind].name));
    assert.ok(await js('document.querySelector(' + selector + ').checkVisibility()'));
    assert.deepEqual(await js('Array.from(document.querySelectorAll(' + selector + '), el => el.textContent)'),
      [creators[kind].name]);
    assert.equal(await js('!!document.querySelector("[data-ask-user-question]")'), false);
  }
  async function expectSentCreator(kind) {
    // The last bubble can be mounted before Chromium paints its text.
    await until('document.querySelectorAll("#nchatList .nmsg.user").length === submitted.length && ' +
      'Array.from(document.querySelectorAll("#nchatList .nmsg.user")).at(-1)?.innerText.trim()');
    const message = await js('Array.from(document.querySelectorAll("#nchatList .nmsg.user")).at(-1).innerText');
    assert.ok(message.includes(await js('submitted.at(-1).text')), 'sent text remains visible');
    assert.ok(message.includes(creators[kind].name), 'sent creator stays with the message');
    assert.equal(await js('document.querySelectorAll(".nbox .nplugin-chip").length'), 0,
      'accepted ' + kind + ' must not leave a creator chip in the follow-up composer');
  }
  async function longTextFlow() {
    const composers = [['.cp-box', '#cpInput', '#cpGo'], ['.nbox', '#nchatInput', '#nchatSend']];
    for (const [i, [host, input, send]] of composers.entries()) {
      const body = '整理以下第 ' + (i + 1) + ' 段素材。' + '按日期保留每条记录。'.repeat(180) + '末尾要求。';
      await js(`(() => {
        const field = document.querySelector('${input}'), data = new DataTransfer();
        field.focus(); data.setData('text/plain', ${JSON.stringify(body)});
        field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      })()`);
      await until('document.querySelector("' + host + ' .catt-text")?.checkVisibility()');
      await click(send);
      await until('submitted.length === ' + (i + 1) + ' && NativeChat.sessionInfo()?.sessionId === "thread"');
      await until('document.querySelectorAll("#nchatList .nmsg.user").length === submitted.length');
      assert.equal(await js('submitted.at(-1).text'), body);
      assert.equal(await js('document.querySelectorAll(".nbox .catt-text").length'), 0, 'accepted long text left in the composer');
      assert.equal(await js('document.querySelector("#nchatInput").value'), '');
    }
    assert.deepEqual(await js('fixtureErrors'), []);
  }
  function starterContent() {
    return js(`Array.from(document.querySelectorAll('#composePanel .cp-hero, #composePanel .cp-hero-note, #cpRecs .appsx-card'))
      .filter(el => el.checkVisibility()).map(el => el.innerText)`);
  }
  async function trySkill(welcome) {
    const before = await js('submitted.length');
    await js(`(() => {
      fixtureData.capabilityCatalog.skills = ['trial-skill', 'disabled-skill'].map(name => ({
        name, scope: 'local', sourceKey: 'pi', localOnly: true, runtimeAvailable: true, enabled: false, available: true,
      }));
      SoduWorkAPI.setMySkills = enabled => new Promise(resolve => {
        window.finishSkillSave = () => {
          for (const row of fixtureData.capabilityCatalog.skills) row.enabled = enabled.includes(row.name);
          resolve({ enabled });
        };
      });
      SoduWorkAPI.refreshMySkills = async () => structuredClone(fixtureData.capabilityCatalog);
      SoduWorkAPI.localSkillPreview = async () => ({ ok: true, text: 'Sample instructions' });
      WorkspaceHost.open('skills', {});
    })()`);
    await click('[data-cap-tab="skills"]');
    await click('[data-skill-details="disabled-skill"]');
    await until('document.querySelector("#capModalBody .cap-source-prose")');
    assert.equal(await js('!!document.querySelector("[data-skill-trial]")'), false);
    await click('#capModalClose');
    await click('[data-skill="trial-skill"]');
    await click('[data-skill-details="trial-skill"]');
    await until('window.finishSkillSave && document.querySelector("#capModalBody .cap-source-prose")');
    assert.equal(await js('!!document.querySelector("[data-skill-trial]")'), false);
    await js('window.finishSkillSave()');
    await click('[data-skill-trial="trial-skill"]');
    await until('document.querySelector(".cp-box .cp-skill-tag")?.checkVisibility()');
    assert.equal(await js('document.querySelector(".cp-box .cp-skill-tag b").textContent'), 'trial-skill');
    assert.equal(await js('!!document.querySelector("[data-ask-user-question]")'), false);
    assert.equal(await js('document.getElementById("cpInput").value'), '');
    assert.equal(await js('document.getElementById("cpAtts").innerText.includes("original.txt")'), false);
    assert.equal(await js('!!document.querySelector(".cp-box .nplugin-chip")'), false);
    assert.deepEqual(await starterContent(), welcome);
    await click('.cp-box .cp-skill-tag [data-remove-skill]');
    await js("WorkspaceHost.open('create', { newSession: true }); void 0");
    await until('document.getElementById("cpInput").value === "普通草稿"');
    assert.ok(await js('document.getElementById("cpAtts").innerText.includes("original.txt")'));
    assert.equal(await js('!!document.querySelector(".cp-box .cp-skill-tag")'), false);
    assert.equal(await js('submitted.length'), before);
    await js("openCapabilitySearchResult('skill', 'trial-skill', 'trial-skill'); void 0");
    await click('[data-skill-trial="trial-skill"]');
    await until('document.querySelector(".cp-box .cp-skill-tag")?.checkVisibility()');
    await type('#cpInput', '整理这份测试记录');
    assert.equal(await js('!!document.querySelector("[data-ask-user-question]")'), false);
    await click('#cpGo');
    await until('submitted.length === ' + (before + 1));
    assert.deepEqual(await js('submitted.at(-1).skills'), ['trial-skill']);
    assert.equal(await js('submitted.at(-1).text'), '整理这份测试记录');
    assert.deepEqual(await js('submitted.at(-1).plugins'), []);
    await until('document.querySelector("#nchatInput")?.checkVisibility()');
    assert.equal(await js('document.querySelectorAll(".nbox [data-remove-skill]").length'), 0);
    await click('.ws-new-chat [data-view="create"]');
    await until('document.getElementById("cpInput").value === "普通草稿"');
    assert.ok(await js('document.getElementById("cpAtts").innerText.includes("original.txt")'));
  }
  async function fillCredential(expected, submit = true) {
    await until('document.querySelector("[data-creation-dialogue] input[type=password]")?.checkVisibility()');
    assert.equal(await js('document.querySelector("#nchatInput").readOnly'), true);
    assert.equal(await js('mailTest.fill()'), expected);
    if (submit) {
      await click('[data-creation-dialogue] [data-creation-choice=next]');
      await until('mailTest.lastField.value === "" && !mailTest.lastField.isConnected');
    }
  }
  async function pickerConnectorFlow() {
    const before = await js('submitted.length');
    await click('.ws-new-chat [data-view="create"]');
    await until('document.querySelector("#cpInput")?.value === "普通草稿"');
    await click('#cpAtts [data-catt-remove]');
    await click('#cpMore');
    await click('#cpMorePlugins [data-more-plugin="local:mcp-studio"]');
    await expectChip('.cp-box', 'connector');
    await js('document.querySelector("#cpInput").select()');
    await type('#cpInput', '连接 https://catalog.invalid/api/mcp，#Projects');
    await click('#cpGo');
    await until('submitted.length === ' + (before + 1));
    assert.equal(await js('submitted.at(-1).text'), '连接「MCP」 #Projects');
    assert.equal(await js('submitted.at(-1).plugins[0].pluginId'), 'local:mcp-studio');
    await until('document.querySelector("[data-creation-field=endpoint]")?.value === "https://catalog.invalid/api/mcp"');
    assert.doesNotMatch(await js('JSON.stringify([submitted.at(-1),localStorage,sessionStorage])'), /catalog[.]invalid/);
    assert.equal(await js('document.getElementById("nchatInput").value'), '');
    await capture('picker-connector');
    const cancel = '[data-creation-dialogue=connector] [data-creation-choice=cancel]';
    await click(cancel);
    if (await js('!!document.querySelector(".nbox .nplugin-chip button")'))
      await click('.nbox .nplugin-chip button');
    await click('#nchatMore');
    await click('#nchatMorePlugins [data-more-plugin="local:mcp-studio"]');
    await expectChip('.nbox', 'connector');
    await type('#nchatInput', 'https://second.invalid/mcp, #Other');
    await click('#nchatSend');
    await until('submitted.length === ' + (before + 2));
    assert.equal(await js('submitted.at(-1).text'), '连接「MCP」 #Other');
    await until('document.querySelector("[data-creation-field=endpoint]")?.value === "https://second.invalid/mcp"');
    assert.doesNotMatch(await js('JSON.stringify([submitted.at(-1),localStorage,sessionStorage])'), /second[.]invalid/);
    await click(cancel);
  }
  async function pastedMySqlFlow() {
    const count = await js('submitted.length');
    const pick = id => click('[data-creation-dialogue=connector] [data-creation-choice="' + id + '"]');
    await js('mailTest.calls.length = fixtureData.myMcpServers.personal.length = 0; WorkspaceHost.open("skills", {}); void 0');
    await click('[data-cap-tab="connections"]');
    await click('#capAddButton');
    // Cancel the first attempt, then paste again in the same thread and confirm locally.
    const composers = [['.cp-box', '#cpInput', '#cpGo'], ['.nbox', '#nchatInput', '#nchatSend']];
    for (const [i, [host, input, send]] of composers.entries()) {
      await expectChip(host, 'connector');
      await type(input, await js('mailTest.mysqlPaste()'));
      assert.equal(await js('mailTest.leaked(document.querySelector(' + JSON.stringify(input) + '))'), false);
      await click(send);
      await until('submitted.length === ' + (count + i + 1));
      assert.equal(await js('submitted.at(-1).text'), '连接「MySQL」');
      assert.equal(await js('submitted.at(-1).plugins[0].pluginId'), creators.connector.pluginId);
      await pick('read');
      await until('document.querySelector("[data-creation-field=MYSQL_DATABASE]")?.checkVisibility()');
      assert.equal(await js('mailTest.leaked()'), false);
      assert.deepEqual(await js('Array.from(document.querySelectorAll("[data-creation-dialogue=connector] [data-creation-field]"), el => el.dataset.creationField)'),
        ['MYSQL_DATABASE']);
      await type('[data-creation-field=MYSQL_DATABASE]', 'paste_fixture_db');
      await pick('next');
      await pick('tls-on');
      await until('document.querySelector("[data-creation-field=MYSQL_PASSWORD]")?.checkVisibility()');
      assert.equal(await js('mailTest.mysqlPrefilled()'), true);
      assert.equal(await js('document.querySelector("#nchatInput").readOnly'), true);
      assert.deepEqual(await js('mailTest.calls'), []);
      await pick(i === 0 ? 'cancel' : 'next');
      await until('mailTest.lastField.value === "" && !mailTest.lastField.isConnected');
      assert.equal(await js('mailTest.leaked()'), false);
    }
    await pick('probe');
    await pick('save');
    await until('mailTest.calls.some(row => row.op === "save")');
    const calls = await js('mailTest.calls');
    assert.deepEqual(calls.map(row => row.op), ['preflight', 'probe', 'save']);
    for (const call of calls) {
      assert.equal(call.target, 'connector-mysql');
      assert.ok(call.correctValue && call.matchesPaste && call.disableTls === 'false' && call.writes === 'false');
    }
    await until('!document.querySelector(".nbox .nplugin-chip")');
    assert.equal(await js('submitted.length'), count + 2);
    assert.equal(await js('mailTest.leaked()'), false);
    assert.doesNotMatch(await js('JSON.stringify([submitted, fixtureCalls, localStorage, sessionStorage, document.body.innerText])'),
      /192[.]0[.]2[.]17|sample_paste_user|paste_fixture_db/);
  }
  async function firstConnectorFlow() {
    const count = await js('submitted.length');
    const pick = id => click('[data-creation-dialogue=connector] [data-creation-choice="' + id + '"]');
    await js('fixtureData.myMcpServers.personal.length = 0; WorkspaceHost.open("skills", {}); void 0');
    await click('[data-cap-tab="connections"]');
    await click('#capAddButton');
    await expectChip('.cp-box', 'connector');
    await type('#cpInput', '连接 PostgreSQL jdbc:postgresql://first-db.invalid:5432/first_schema?user=first_reader #财务');
    await click('#cpGo');
    await until('submitted.length === ' + (count + 1));
    assert.equal(await js('submitted.at(-1).text'), '连接「PostgreSQL」 #财务');
    await pick('read');
    await pick('tls-on');
    await until('document.querySelector("[data-creation-field=PG_PASSWORD]")?.checkVisibility()');
    assert.equal(await js('document.getElementById("nchatInput").value'), '');
    assert.doesNotMatch(await js('JSON.stringify([submitted, fixtureCalls, localStorage, sessionStorage, document.body.innerText])'),
      /first-db[.]invalid|first_reader|first_schema/);
    await pick('cancel');
  }
  async function gmailFlow() {
    const choice = key => '[data-creation-dialogue] [data-creation-choice="' + key + '"]';
    await click('#nchatMore');
    await click('#nchatMorePop [data-create-kind="connector"]');
    await type('#nchatInput', '连接「Gmail」');
    await click('#nchatSend');
    await until('submitted.length === 6');
    assert.equal(await js('submitted.at(-1).plugins[0].pluginId'), 'local:mcp-studio');
    await click(choice('read'));
    await fillCredential('GOOGLE_ACCESS_TOKEN', false);
    await click(choice('cancel'));
    await until('mailTest.lastField.value === "" && !mailTest.lastField.isConnected');
    assert.deepEqual(await js('mailTest.calls'), []);
    assert.equal(await js('document.querySelector("#nchatInput").readOnly'), false);
    assert.equal(await js('mailTest.leaked()'), false);
    assert.equal(await js('fixtureData.myMcpServers.personal.length'), 0);
    await js('mailTest.calls.length = 0');
    await type('#nchatInput', '连接「Gmail」');
    await click('#nchatSend');
    await until('submitted.length === 7');
    assert.equal(await js('submitted.at(-1).plugins[0].pluginId'), 'local:mcp-studio');
    await until('document.querySelector("[data-creation-choice=read]")?.checkVisibility()');
    await capture('gmail-permissions');
    await click(choice('read'));
    await until('document.querySelector("[data-creation-field=GOOGLE_ACCESS_TOKEN]")?.checkVisibility()');
    assert.deepEqual(await js('mailTest.calls'), []);
    await capture('gmail-card');
    await click(choice('next'));
    await until('document.querySelector("[data-creation-dialogue] [role=status]")?.checkVisibility()');
    await fillCredential('GOOGLE_ACCESS_TOKEN');
    assert.equal(await js('document.querySelectorAll("[data-creation-dialogue] .nmsg").length'), 0);
    assert.equal(await js('document.querySelector("#nchatInput").value'), '');
    assert.equal(await js('submitted.length'), 7, 'local replies stay out of model prompts');
    assert.equal(await js('mailTest.leaked()'), false);
    await click(choice('probe'));
    await until('document.querySelector("[data-creation-choice=save]")?.checkVisibility()');
    assert.deepEqual(await js('mailTest.calls.map(row => row.op)'), ['preflight', 'probe']);
    await capture('gmail-confirm');
    await click(choice('save'));
    await until('mailTest.calls.some(row => row.op === "save")');
    await capture('gmail-saved');
    const calls = await js('mailTest.calls');
    assert.deepEqual(calls.map(row => row.op), ['preflight', 'probe', 'save']);
    for (const row of calls) {
      assert.equal(row.correctValue, true);
      assert.equal(row.target, 'connector-gmail');
      assert.equal(row.id, calls[0].id);
      assert.equal(row.writes, 'false');
      assert.deepEqual(row.tools, ['list_labels', 'list_messages', 'get_message']);
    }
    assert.equal(await js('mailTest.leaked()'), false);
    assert.equal(await js('submitted.length'), 7);
    assert.equal(await js('fixtureData.myMcpServers.personal[0].enabled'), true);
  }
  async function packageFlow(kind) {
    const skill = kind === 'skill', count = skill ? 9 : 8;
    const choice = id => '[data-creation-dialogue="' + kind + '"] [data-creation-choice="' + id + '"]';
    const publish = ready => js('packageTest.publish("' + kind + '",' + ready + ')');
    const calls = () => js('packageTest.operations.filter(op => op.startsWith("' + kind + '-"))');
    const dialog = 'document.querySelector("[data-creation-dialogue=' + kind + ']")';
    await click('#nchatMore');
    await click('#nchatMorePop [data-create-kind="' + kind + '"]');
    await type('#nchatInput', skill ? '把周报整理做成技能' : '把周报整理做成插件');
    await click('#nchatSend');
    await until('submitted.length === ' + count);
    assert.equal(await js('submitted.at(-1).plugins[0].pluginId'), skill ? 'local:skill-studio' : 'local:plugin-builder');
    await expectSentCreator(kind);
    await publish(false);
    const card = '.nmsg.ai[data-delivery-current=true][data-delivery-final=true] .nplugin-draft[data-skill-package=' + skill + ']';
    await until('document.querySelector("' + card + '")');
    assert.deepEqual(await calls(), []);
    await publish(true);
    const review = card + ' [data-install-plugin-draft]';
    await until('document.querySelector("' + review + '")?.checkVisibility() && !document.querySelector("' + review + '").disabled');
    assert.equal(await js('document.querySelector("' + review + '").textContent.trim()'), '检查并安装');
    assert.deepEqual(await calls(), [], 'a ready package does not start a review until clicked');
    await capture(kind + '-ready');
    await click(review);
    if (skill) {
      await until('document.querySelector(".cap-package-content pre")?.checkVisibility()');
      assert.equal(await js('document.getElementById("capModalTitle").innerText'), '安装技能');
      assert.equal(await js('!!document.getElementById("capSkillPreflight")'), false);
      await click('#capModalCancel');
      await until('document.getElementById("capModalLayer").hidden && document.querySelector("' + review + '")?.checkVisibility()');
      assert.deepEqual(await calls(), ['skill-read', 'skill-check', 'skill-preview'], 'cancelling does not install');
      await click(review);
      await until('document.querySelector(".cap-skill-detail-modal #capImportDo:enabled")?.checkVisibility()');
      assert.equal(await js('document.getElementById("capModalTitle").innerText'), '安装技能');
      assert.equal(await js('document.getElementById("capImportDo").innerText'), '安装并启用');
      assert.match(await js('document.querySelector("#capModalBody .cap-import-card code").innerText'), /SHA-256 c{20}/);
      assert.match(await js('document.getElementById("capModalBody").innerText'), /包含脚本.*不会在导入时执行/);
      assert.deepEqual(await js('Array.from(document.querySelectorAll(".cap-package-tree [data-package-file]"), el => el.dataset.packageFile)'),
        ['SKILL.md', 'scripts/summary.py']);
      await until('document.querySelector(".cap-package-content pre")?.checkVisibility()');
      assert.equal(await js('document.querySelector(".cap-package-content pre").textContent'), '# Weekly summary\nSummarize the completed work.');
    } else {
      await until('document.querySelector("#capLocalOnly")?.checkVisibility()');
      assert.match(await js('document.getElementById("capModalBody").innerText'), /网络访问/);
    }
    assert.equal(await js('document.querySelector("' + card + '")?.checkVisibility()'), false);
    const preview = skill ? ['skill-read', 'skill-check', 'skill-preview', 'skill-read', 'skill-check', 'skill-preview'] : ['plugin-read', 'plugin-preview'];
    assert.deepEqual(await calls(), preview);
    await capture(kind + '-review');
    if (skill) {
      await click('.cap-package-tree [data-package-file="scripts/summary.py"]');
      await until('document.querySelector(".cap-package-content pre")?.textContent === "# Example script"');
      preview.push('skill-preview');
      assert.deepEqual(await calls(), preview, 'reading a script does not install the package');
      await click('#capImportDo');
      await until('document.querySelector("' + card + ' button:disabled")?.checkVisibility()');
      assert.equal(await js('document.querySelector("' + card + ' button:disabled").textContent'), '已安装');
      assert.equal(await js('!!document.querySelector("' + review + '") || !!' + dialog), false);
    } else {
      await click('#capLocalOnly');
      await until(dialog + '?.querySelector("[data-creation-choice=setup]")?.checkVisibility()');
      assert.equal(await js('document.getElementById("capModalLayer").hidden'), true);
      assert.doesNotMatch(await js(dialog + '.innerText'), /确认安装此插件|仅安装/);
      await until('document.querySelector("' + card + ' button:disabled")?.checkVisibility()');
      assert.equal(await js('document.querySelector("' + card + ' button:disabled").textContent'), '已安装');
      assert.equal(await js('!!document.querySelector("' + review + '")'), false);
      await capture('plugin-setup-installed');
      await click(choice('setup'));
      await type('#nchatInput', 'sample-region');
      await click('#nchatSend');
      await click(choice('save'));
      await until(dialog + '?.innerText.includes("偏好已保存")');
      await click(choice('connect'));
      await click(choice('read'));
      await click(choice('probe'));
      await click(choice('save'));
      await until(dialog + '?.innerText.includes("已保存并启用")');
      assert.equal(await js('fixtureData.myMcpServers.personal.at(-1).name'), 'Orders');
    }
    assert.deepEqual(await calls(), [...preview, kind + '-read', kind + '-install']);
    assert.equal(await js('submitted.length'), count);
    assert.equal(await js('NativeChat.sessionInfo()?.sessionId'), 'thread');
    assert.equal(await js('document.querySelector("#nchatInput").checkVisibility() && !document.querySelector(".cap-modal")?.checkVisibility()'), true);
    assert.equal(await js('packageTest.leaked() || mailTest.leaked()'), false);
    await capture(kind + '-installed');
  }
  async function customConnectorFlow() {
    const choice = id => '[data-creation-dialogue="connector"] [data-creation-choice="' + id + '"]';
    await click('#nchatMore');
    await click('#nchatMorePop [data-create-kind="connector"]');
    await type('#nchatInput', '接入这个服务 https://orders.invalid/mcp');
    await click('#nchatSend');
    await until('submitted.length === 10');
    assert.equal(await js('submitted.at(-1).text'), '连接「MCP」');
    assert.doesNotMatch(await js('JSON.stringify([submitted,localStorage,sessionStorage])'), /orders\.invalid/);
    await js('mailTest.calls.length = 0');
    await until('document.querySelector("[data-creation-field=endpoint]")?.value === "https://orders.invalid/mcp"');
    await type('[data-creation-field=headers]', 'X-API-Key');
    await click(choice('next'));
    await until('document.querySelector("[data-creation-dialogue=connector]")?.innerText.includes("orders.invalid")');
    assert.deepEqual(await js('mailTest.calls'), []);
    await click(choice('read'));
    await fillCredential('X-API-Key');
    await click(choice('probe'));
    await click(choice('save'));
    await until('mailTest.calls.some(call => call.op === "save")');
    for (const call of await js('mailTest.calls')) {
      assert.equal(call.target, 'https://orders.invalid/mcp');
      assert.equal(call.correctValue, true);
    }
    assert.equal(await js('mailTest.leaked()'), false);
    assert.doesNotMatch(await js('JSON.stringify([submitted,localStorage,sessionStorage])'), /orders\.invalid/);
    assert.deepEqual(await js('mailTest.calls.map(call => call.op)'), ['preflight', 'probe', 'save']);
    assert.equal(await js('submitted.length'), 10);
    await capture('custom-connection');
  }
  async function databaseFlow() {
    const choice = id => '[data-creation-dialogue="connector"] [data-creation-choice="' + id + '"]';
    const send = async value => { await type('#nchatInput', value); await click('#nchatSend'); };
    const guide = 'document.querySelector("[data-creation-dialogue=connector]")';
    await js('mailTest.calls.length = 0');
    await click('#nchatMore');
    await click('#nchatMorePop [data-create-kind="connector"]');
    await send('连接华东生产的 PostgreSQL 数据库，用于订单');
    await until('submitted.length === 11');
    await click(choice('read'));
    await type('[data-creation-field=PG_HOST]', 'db.example.invalid');
    await type('[data-creation-field=PG_DATABASE]', 'sample_orders');
    await type('[data-creation-field=PG_USER]', 'reader');
    await click(choice('next'));
    await click(choice('tls-on'));
    await fillCredential('PG_PASSWORD');
    await click(choice('probe'));
    await until(guide + '?.innerText.includes("没有收到数据库实测结果")');
    assert.equal(await js(guide + '.querySelector("[data-creation-choice=save]")'), null);
    await click(choice('retry'));
    await until(guide + '?.innerText.includes("数据库认证失败")');
    assert.equal(await js('mailTest.leaked() || mailTest.calls.some(row => row.op === "save")'), false);
    await click(choice('change-details'));
    await until('document.activeElement?.dataset.creationField === "PG_HOST"');
    const database = '[data-creation-field=PG_DATABASE]';
    await js('mailTest.correction = document.querySelector(' + JSON.stringify(database) + ')');
    assert.equal(await js('mailTest.correction.value === "sample_orders" && !mailTest.correction.hasAttribute("value")'), true);
    assert.equal(await js(guide + '.querySelector("input[type=password]")'), null);
    await js('mailTest.correction.select()');
    await type(database, 'sample_corrected');
    await click(choice('next'));
    assert.equal(await js('mailTest.correction.value'), '');
    assert.equal(await js('mailTest.calls.filter(row => row.op === "probe").length'), 2);
    assert.equal(await js(guide + '.querySelector("[data-creation-choice=save]")'), null);
    await click(choice('probe'));
    await until(guide + '?.innerText.includes("数据库连接和账号验证通过")');
    await until(guide + '?.innerText.includes("#华东 #生产 #订单")');
    await click(choice('tags'));
    await until('document.activeElement?.dataset.creationField === "tags"');
    await send('华东，生产，财务，华东');
    await until(guide + '?.innerText.includes("#华东 #生产 #财务")');
    await capture('database-confirm');
    await click(choice('save'));
    await until('fixtureData.myMcpServers.personal.at(-1).templateKey === "connector-postgres"');
    assert.deepEqual(await js('fixtureData.myMcpServers.personal.at(-1).tags'), ['华东', '生产', '财务']);
    assert.equal(await js('mailTest.calls.at(-1).disableTls'), 'false');
    assert.equal(await js('mailTest.calls.filter(row => row.op === "save").length'), 1);
    assert.equal(await js('submitted.length'), 11);
    assert.equal(await js('mailTest.leaked()'), false);
    assert.doesNotMatch(await js('JSON.stringify([submitted,localStorage,sessionStorage,document.body.innerText])'),
      /sample_orders|sample_corrected|db\.example\.invalid/);
  }
  async function databaseFollowUp(id) {
    // The instance selection belongs to the host, never to the model prompt.
    await until('!document.querySelector(".nbox .nplugin-chip")');
    assert.deepEqual(await js('mailTest.remembered'), [['local', id]]);
    const count = await js('submitted.length');
    const query = '查询sample_plan前10条数据';
    await type('#nchatInput', query);
    await click('#nchatSend');
    await until('submitted.length === ' + (count + 1));
    const followUp = await js('submitted.at(-1)');
    assert.equal(followUp.ref, 'local');
    assert.equal(followUp.text, query);
    assert.equal(followUp.clearPluginSelection, true);
    assert.deepEqual(followUp.plugins, []);
    assert.equal(JSON.stringify(followUp).includes(id), false);
    assert.doesNotMatch(JSON.stringify(followUp), /private_orders|private_drafts|ledger\.example\.invalid|reporting_sample|report_reader|demo\.example\.invalid/);
    assert.equal(await js('mailTest.leaked()'), false);
  }
  async function jdbcFlow() {
    const count = await js('submitted.length');
    const guide = 'document.querySelector("[data-creation-dialogue=connector]")';
    const choice = id => '[data-creation-dialogue="connector"] [data-creation-choice="' + id + '"]';
    // Isolate first-time setup from the preceding connection's account-reuse prompt.
    await js('mailTest.calls.length = mailTest.remembered.length = 0; fixtureData.myMcpServers.personal.pop(); void 0');
    await click('#nchatMore');
    await click('#nchatMorePop [data-create-kind="connector"]');
    await type('#nchatInput', '连接「MySQL」\n' +
      'jdbc:postgresql://ledger.example.invalid:55432/reporting_sample?currentSchema=public\n用户名：report_reader');
    await click('#nchatSend');
    await until(guide + '?.querySelector("[data-creation-choice=use-address]")?.checkVisibility()');
    assert.match(await js(guide + '.querySelector("[data-creation-choice=use-address]").innerText'), /PostgreSQL/i);
    assert.match(await js(guide + '.querySelector("[data-creation-choice=use-requested]").innerText'), /MySQL/i);
    assert.equal(await js(guide + '.querySelector("[data-creation-choice=read], [data-creation-field]")'), null);
    assert.equal(await js('submitted.at(-1).text'), '连接「MySQL」');
    assert.doesNotMatch(await js('JSON.stringify([submitted, fixtureCalls, localStorage, sessionStorage, document.body.innerText])'),
      /ledger[.]example[.]invalid|reporting_sample|report_reader/);
    await capture('jdbc-conflict');
    await click(choice('use-address'));
    await click(choice('read'));
    await until(guide + '?.querySelector("[data-creation-choice=tls-on]")?.checkVisibility()');
    assert.ok(await js(guide + '.querySelector("[data-creation-choice=tls-off]")?.checkVisibility()'));
    assert.equal(await js(guide + '.querySelector("input[type=password], [data-creation-field]")'), null);
    await capture('jdbc-tls-choice');
    await click(choice('tls-on'));
    await until(guide + '?.querySelector("[data-creation-field=PG_PASSWORD]")?.checkVisibility()');
    assert.equal(await js(guide + '.querySelector("input[type=text]")'), null);
    assert.doesNotMatch(await js(guide + '.innerText'), /ledger\.example\.invalid|reporting_sample|report_reader/);
    assert.deepEqual(await js('mailTest.calls'), []);
    await capture('jdbc-credentials');
    await fillCredential('PG_PASSWORD');
    await click(choice('probe'));
    await until(guide + '?.querySelector("[data-creation-choice=change-tls]")?.checkVisibility()');
    assert.equal(await js(guide + '.querySelector("[data-creation-choice=save]")'), null);
    assert.equal(await js('mailTest.leaked()'), false);
    await capture('jdbc-tls-failed');
    await click(choice('change-tls'));
    await click(choice('tls-off'));
    await until(guide + '?.querySelector("[data-creation-choice=probe]")?.checkVisibility()');
    assert.deepEqual(await js('mailTest.calls.map(call => call.op)'), ['preflight', 'probe']);
    assert.equal(await js('mailTest.leaked()'), false);
    await capture('jdbc-tls-changed');
    await click(choice('probe'));
    assert.deepEqual(await js('mailTest.remembered'), []);
    await click(choice('save'));
    await until('mailTest.calls.some(row => row.op === "save")');
    const calls = await js('mailTest.calls');
    assert.deepEqual(calls.map(call => call.op), ['preflight', 'probe', 'preflight', 'probe', 'save']);
    assert.deepEqual(calls.map(call => call.disableTls), ['false', 'false', 'true', 'true', 'true']);
    for (const call of calls) {
      assert.equal(call.target, 'connector-postgres');
      assert.equal(call.id, calls[0].id);
      assert.ok(call.matchesJdbc && call.correctValue);
      assert.equal(call.writes, 'false');
      assert.deepEqual(call.tools, ['list_tables', 'describe_table', 'read_rows']);
    }
    const saved = await js('fixtureData.myMcpServers.personal.at(-1)');
    assert.equal(saved.templateKey, 'connector-postgres');
    assert.equal(saved.enabled, true);
    assert.equal(saved.id, calls[0].id);
    assert.equal(await js('submitted.length'), count + 1);
    assert.equal(await js('mailTest.leaked()'), false);
    await databaseFollowUp(saved.id);
  }
  async function mongoFlow() {
    const count = await js('submitted.length');
    const choice = id => '[data-creation-dialogue="connector"] [data-creation-choice="' + id + '"]';
    const choose = id => click(choice(id));
    const field = key => '[data-creation-dialogue="connector"] [data-creation-field="' + key + '"]';
    const host = 'document.querySelector(' + JSON.stringify(field('MONGO_HOST')) + ')';
    await js('mailTest.calls.length = 0');
    await click('#nchatMore');
    await click('#nchatMorePop [data-create-kind="connector"]');
    await type('#nchatInput', '连接「MongoDB」');
    await click('#nchatSend');
    await choose('read');
    await until(host + '?.checkVisibility() && document.activeElement === ' + host);
    assert.match(await js(host + '.placeholder'), /:27017/);
    const authDb = 'document.querySelector(' + JSON.stringify(field('MONGO_AUTH_DB')) + ')';
    assert.equal(await js(authDb + ' === null'), true);
    // Exercise the real focus style even though the test window stays hidden.
    win.webContents.debugger.attach();
    try {
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      for (const deviceScaleFactor of [1, 2]) {
        await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride',
          { width: 1280 + deviceScaleFactor, height: 840, deviceScaleFactor, mobile: false });
        await until('devicePixelRatio === ' + deviceScaleFactor);
        const width = await js('((card) => { const edge = getComputedStyle(card, "::before");' +
          'return (parseFloat(getComputedStyle(card).borderWidth) + parseFloat(edge.borderWidth) * ' +
          '(edge.transform === "none" ? 1 : new DOMMatrix(edge.transform).a)) * devicePixelRatio;' +
          '})(' + host + '.closest(".nask-ui"))');
        assert.equal(width, 1, 'Connector guide border at ' + deviceScaleFactor + 'x');
      }
      await win.webContents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
      await capture('mongodb-host');
      const skins = await js('SkinRegistry.getSelectableSkins().map(item => item.id)');
      assert.equal(skins.length, 7);
      for (const id of [...skins, 'soduwork-logo']) {
        await js('applySkin(' + JSON.stringify(id) + ');void 0');
        await js(`Promise.all(document.querySelector('[data-creation-dialogue]').getAnimations({ subtree:true })
          .filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => {}))).then(() => true)`);
        const style = await js(`(() => {
          const card = document.querySelector('[data-creation-dialogue]');
          const button = card.querySelector('[data-creation-choice=next]');
          const input = card.querySelector('[data-creation-field=MONGO_HOST]');
          input.focus();
          const probe = document.createElement('span');
          probe.style.cssText = 'background:var(--action-primary,var(--accent)); color:var(--accent)';
          card.append(probe);
          const actual = getComputedStyle(button), expected = getComputedStyle(probe);
          const result = {
            fill: actual.backgroundImage, expected: expected.backgroundImage,
            focus: getComputedStyle(input).outlineColor, accent: expected.color,
            overflow: card.scrollWidth - card.clientWidth,
          };
          probe.remove();
          return result;
        })()`);
        assert.equal(style.focus, style.accent, id);
        assert.equal(style.fill, style.expected, id);
        assert.ok(style.overflow < 2, id);
        if (id === 'box-biz') {
          assert.match(style.fill, /linear-gradient/);
          await capture('mongodb-gradient');
        }
      }
      const color = style => js('getComputedStyle(' + host + ').' + style);
      const light = await color('backgroundColor');
      await js(host + '.style.cssText = "--bg-0:rgb(19, 24, 30);--ink:rgb(244, 245, 246);--accent:rgb(139, 143, 246)"');
      await until('getComputedStyle(' + host + ').backgroundColor === "rgb(19, 24, 30)"');
      assert.equal(await color('color'), 'rgb(244, 245, 246)');
      assert.equal(await color('outlineColor'), 'rgb(139, 143, 246)');
      await js(host + '.removeAttribute("style")');
      await until('getComputedStyle(' + host + ').backgroundColor === ' + JSON.stringify(light));
    } finally { win.webContents.debugger.detach(); }
    await type(field('MONGO_HOST'), 'mongo.example.invalid:65536');
    await choose('next');
    assert.equal(await js(host + '.value'), 'mongo.example.invalid:65536');
    await until('document.querySelector("[data-creation-dialogue=connector] [role=status]")?.innerText.includes("65535")');
    await js(host + '.select()');
    await type(field('MONGO_HOST'), 'mongo.example.invalid:27018');
    await choose('next');
    await until('document.activeElement?.dataset.creationField === "MONGO_DATABASE"');
    await type(field('MONGO_DATABASE'), 'mydb');
    const enter = composing => js('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", ' +
      '{ key: "Enter", bubbles: true, cancelable: true, isComposing: ' + composing + ' }))');
    await enter(true);
    assert.equal(await js('document.activeElement.dataset.creationField'), 'MONGO_DATABASE');
    await enter(false);
    await until('document.activeElement?.dataset.creationField === "MONGO_USER"');
    await type(field('MONGO_USER'), 'reader');
    await choose('next');
    await choose('tls-on');
    await fillCredential('MONGO_PASSWORD');
    async function replaceAuthDb(value) {
      await js(authDb + '.select()');
      await type(field('MONGO_AUTH_DB'), value);
      await choose('next');
    }
    assert.equal(await js('document.querySelector(' + JSON.stringify(choice('change-auth-db')) + ') === null'), true);
    await choose('probe');
    await until('document.querySelector("[data-creation-dialogue=connector]")?.innerText.includes("数据库认证失败")');
    await choose('change-auth-db');
    await until(authDb + '?.value === "admin"');
    await replaceAuthDb('invalid/name');
    assert.equal(await js(authDb + '.value'), 'invalid/name');
    await replaceAuthDb('mydb');
    assert.equal(await js('mailTest.calls.some(row => row.op === "save")'), false);
    for (const id of ['probe', 'save']) await choose(id);
    await until('fixtureData.myMcpServers.personal.at(-1).templateKey === "connector-mongodb"');
    assert.equal(await js('mailTest.calls.at(-1).disableTls'), 'false');
    assert.equal(await js('mailTest.calls.filter(row => row.op === "save").length'), 1);
    assert.equal(await js('mailTest.leaked()'), false);
    assert.equal(await js('submitted.length'), count + 1);
    assert.doesNotMatch(await js('JSON.stringify([submitted,localStorage,sessionStorage,document.body.innerText])'),
      /mongo\.example\.invalid|mydb/);
  }
  async function databaseTlsFlow() {
    for (const [provider, address, choice, key] of [
      ['mysql', 'jdbc:mysql://db.example.invalid/sample?user=reader&sslMode=DISABLED', 'tls-on', 'disableTls'],
      ['redis', 'redis://reader@cache.example.invalid:6380/2', 'tls-off', 'redisTls'],
    ]) {
      await js('mailTest.calls.length = 0');
      await click('#nchatMore');
      await click('#nchatMorePop [data-create-kind="connector"]');
      await type('#nchatInput', '连接「' + provider + '」\n' + address);
      await click('#nchatSend');
      const select = id => click('[data-creation-dialogue="connector"] [data-creation-choice="' + id + '"]');
      await select('read');
      await select(choice);
      await fillCredential(provider.toUpperCase() + '_PASSWORD');
      for (const id of ['probe', 'save']) await select(id);
      await until('mailTest.calls.some(row => row.op === "save")');
      const calls = await js('mailTest.calls');
      assert.deepEqual(calls.map(call => call.op), ['preflight', 'probe', 'save']);
      for (const call of calls) {
        assert.equal(call.target, 'connector-' + provider);
        assert.ok(call.correctValue && call[key] === 'false' && call.writes === 'false');
      }
      assert.equal(await js('mailTest.leaked()'), false);
    }
  }
  async function databaseWriteFlow() {
    await js('mailTest.calls.length = mailTest.remembered.length = 0');
    await click('#nchatMore');
    await click('#nchatMorePop [data-create-kind="connector"]');
    await type('#nchatInput', '连接「MySQL」 #开发库\njdbc:mysql://demo.example.invalid/store?user=writer');
    await click('#nchatSend');
    const select = id => click('[data-creation-dialogue="connector"] [data-creation-choice="' + id + '"]');
    await select('write');
    await select('limited-resources');
    await select('next');
    await until('document.querySelector("[data-creation-dialogue=connector]")?.innerText.includes("请填写至少一个授权范围")');
    await type('[data-creation-field=DATA_WRITE_SCOPE]', 'private_orders');
    await type('[data-creation-field=SCHEMA_WRITE_SCOPE]', 'private_drafts');
    await select('next');
    await select('tls-on');
    await fillCredential('MYSQL_PASSWORD');
    for (const id of ['probe', 'save']) await select(id);
    await until('mailTest.calls.some(row => row.op === "save")');
    const calls = await js('mailTest.calls');
    assert.deepEqual(calls.map(call => call.op), ['preflight', 'probe', 'save']);
    for (const call of calls) {
      assert.equal(call.target, 'connector-mysql');
      assert.ok(call.correctValue && call.writes === 'true' && call.scoped);
      assert.ok(call.tools.includes('database_change') && !call.tools.includes('insert_row'));
    }
    assert.doesNotMatch(await js('JSON.stringify(submitted)'), /private_orders|private_drafts|demo[.]example[.]invalid/);
    assert.equal(await js('mailTest.leaked()'), false);
    await databaseFollowUp(calls.at(-1).id);
  }
  async function catalogDatabaseFlow() {
    const count = await js('submitted.length');
    const choose = id => click('[data-creation-dialogue="connector"] [data-creation-choice="' + id + '"]');
    const request = '连接 SampleDB sampledb://viewer@ledger.invalid:4700/reports #财务';
    await js('mailTest.calls.length = 0');
    await type('#nchatInput', request);
    await click('#nchatSend');
    await until('submitted.length === ' + (count + 1));
    assert.equal(await js('submitted.at(-1).plugins[0]?.pluginId'), creators.connector.pluginId);
    for (const id of ['read', 'tls-on']) await choose(id);
    await fillCredential('SAMPLE_PASS', false);
    // Unloading the creator must wipe the private fields and invalidate its button.
    assert.equal(await js(`(() => {
      const oldButton = document.querySelector('[data-creation-choice=next]');
      const registry = SoduWorkCreatorRegistry, old = registry.get('connector');
      if (!registry.remove(old) || SoduWorkCreation.intent(${JSON.stringify(request)}) ||
          SoduWorkCreation.intent('创建技能') !== 'skill' || oldButton.isConnected) return false;
      registry.register(old);
      oldButton.click();
      return !registry.remove(old);
    })()`), true);
    await until('mailTest.lastField.value === "" && !mailTest.lastField.isConnected');
    assert.equal(await js('mailTest.leaked()'), false);
    assert.deepEqual(await js('mailTest.calls'), []);
    await type('#nchatInput', request);
    await click('#nchatSend');
    for (const id of ['read', 'tls-on']) await choose(id);
    await fillCredential('SAMPLE_PASS');
    for (const id of ['probe', 'save']) await choose(id);
    await until('fixtureData.myMcpServers.personal.at(-1)?.templateKey === "connector-sampledb"');
    assert.deepEqual(await js('fixtureData.myMcpServers.personal.at(-1).tags'), ['财务']);
    assert.deepEqual(await js('mailTest.calls.map(row => row.op)'), ['preflight', 'probe', 'save']);
    assert.equal(await js('submitted.length'), count + 2);
    assert.equal(await js('mailTest.leaked()'), false);
  }
  async function managedConnectorFlow() {
    const count = await js('submitted.length');
    await js('mailTest.calls.length = 0');
    await click('#nchatMore');
    await click('#nchatMorePop [data-create-kind="connector"]');
    await type('#nchatInput', '连接库存服务 #研发');
    await click('#nchatSend');
    const choose = id => click('[data-creation-dialogue="connector"] [data-creation-choice="' + id + '"]');
    await choose('read');
    await fillCredential('PERSONAL_API_KEY');
    await choose('probe');
    await until('document.querySelector("[data-creation-dialogue=connector]")?.innerText.includes("尚未验证账号身份")');
    await capture('managed-connection');
    await choose('save');
    await until('fixtureData.myMcpServers.personal.at(-1).oauth?.connectionId === "inventory-reference"');
    assert.deepEqual(await js('fixtureData.myMcpServers.personal.at(-1).tags'), ['研发']);
    assert.equal(await js('submitted.length'), count + 1);
    assert.equal(await js('submitted.at(-1).plugins[0].pluginId'), 'local:mcp-studio');
    assert.deepEqual(await js('mailTest.calls.map(item => item.op)'), ['authorize', 'preflight', 'probe', 'save']);
    assert.equal(await js('mailTest.leaked()'), false);
  }
  async function customLoginFlow() {
    const count = await js('submitted.length');
    const guide = 'document.querySelector("[data-creation-dialogue=connector] .nask-ui")';
    const choose = id => click('[data-creation-dialogue="connector"] [data-creation-choice="' + id + '"]');
    const html = '<p>https://projects.invalid/mcp requires OAuth login.</p>' +
      '<pre>X-MCP-Key: &lt;系统客户端密钥&gt;\nAuthorization: Bearer &lt;最终用户 Keycloak JWT&gt;</pre>';
    const [checked] = await require('../main/pi-session/creation-inputs.cjs').prepare([
      { name: 'projects.html', data: Buffer.from(html) },
    ], true);
    await js(`(() => {
      const data = new DataTransfer(), picker = document.querySelector('#nchatFile');
      data.items.add(new File([${JSON.stringify(checked.data.toString())}],
        'projects.html', { type: 'text/html' }));
      picker.files = data.files; picker.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await until('document.querySelector("#nchatAtts").innerText.includes("projects.html")');
    await type('#nchatInput', '参照这个文件帮我创建项目连接器 #研发');
    await click('#nchatSend');
    await until('submitted.length === ' + (count + 1));
    assert.deepEqual(await js('submitted.at(-1).fileNames'), ['projects.html']);
    assert.equal(await js('submitted.at(-1).plugins[0].pluginId'), 'local:mcp-studio');
    await js('mailTest.calls.length = 0; packageTest.publishConnection("projects")');
    await until(guide + '?.innerText.includes("此服务需要登录授权")');
    assert.equal(await js(guide + '.querySelector("input[type=password], [data-creation-choice=oauth]")'), null);
    assert.deepEqual(await js('mailTest.calls'), []);
    await capture('custom-login-unavailable');
    await js('packageTest.publishProjectPolicy()');
    await choose('retry');
    await until(guide + '?.innerText.includes("list_projects")');
    await choose('read');
    await until(guide + '?.innerText.includes("projects.read")');
    assert.equal(await js(guide + '.querySelector("input[type=password]")'), null);
    assert.deepEqual(await js('mailTest.calls'), []);
    await capture('custom-login-confirm');
    await choose('oauth');
    await choose('probe');
    await until(guide + '?.innerText.includes("身份验证通过")');
    await choose('save');
    await until('fixtureData.myMcpServers.personal.at(-1).oauth?.connectionId === "project-grant"');
    assert.deepEqual(await js('mailTest.calls.map(item => item.op)'), ['authorize', 'browser', 'preflight', 'probe', 'save']);
    assert.equal(await js('fixtureData.myMcpServers.personal.at(-1).templateKey'), 'managed:projects');
    assert.deepEqual(await js('fixtureData.myMcpServers.personal.at(-1).tags'), ['研发']);
    assert.equal(await js('submitted.length'), count + 1);
    assert.doesNotMatch(await js('JSON.stringify([submitted, localStorage, sessionStorage, document.body.innerText])'),
      /project-attempt\.fixture|code_challenge|project-grant/);
  }
  async function previewRedirect() {
    const { WebContentsView } = electron;
    const view = new WebContentsView({ webPreferences: { partition: 'preview-fixture', sandbox: true, nodeIntegration: false } });
    const wc = view.webContents;
    const website = 'https://catalog.invalid/login';
    const issuer = 'https://accounts.invalid/realms/staff';
    const visited = [];
    wc.session.protocol.handle('https', request => {
      visited.push(request.url);
      return new Response('<button>Sign in</button><script>document.querySelector("button").onclick = () => {' +
        'location.href="' + issuer + '/protocol/openid-connect/auth?state=private"}</script>',
        { headers: { 'content-type': 'text/html' } });
    });
    let timer;
    try {
      const found = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(Error('Expected a browser redirect')), 5000);
        require('../main/connector-login-preview.cjs').bind(wc, website, resolve);
      });
      await wc.loadURL(website);
      await wc.executeJavaScript('document.querySelector("button").click()', true);
      assert.equal(await found, issuer);
      assert.ok(visited.length && visited.every(url => new URL(url).origin === new URL(website).origin));
    } finally {
      clearTimeout(timer);
      wc.close();
    }
  }
  async function privateRegistrationFlow() {
    const choose = id => click('[data-creation-dialogue="connector"] [data-creation-choice="' + id + '"]');
    await js('mailTest.personal = true; mailTest.calls.length = 0');
    await click('#nchatMore');
    await click('#nchatMorePop [data-create-kind="connector"]');
    await type('#nchatInput', '连接 https://intranet.invalid/api/mcp， #研发');
    await click('#nchatSend');
    await until('document.querySelector("[data-creation-field=endpoint]")?.value === "https://intranet.invalid/api/mcp"');
    await choose('next');
    await until('document.querySelector("[data-creation-choice=oauth]")?.textContent.includes("注册公开客户端并登录")');
    assert.deepEqual(await js('mailTest.calls.map(item => item.op)'), ['discover']);
    const login = '.connector-login-actions .sw-btn-primary';
    assert.equal(await js('document.querySelector("' + login + '").textContent'), '注册公开客户端并登录');
    await click('.connector-login-actions .sw-btn:not(.sw-btn-primary)');
    await until('document.querySelector("[data-creation-field=issuer]")?.value === "https://login.invalid"');
    await type('[data-creation-field=header]', 'X-MCP-Key');
    await choose('next');
    await until('document.querySelector(".connector-login-preview")?.textContent.includes("X-MCP-Key")');
    await js("applySkin('box-biz'); void 0");
    await until('getComputedStyle(document.querySelector("' + login + '")).backgroundImage.includes("linear-gradient")');
    win.webContents.debugger.attach();
    try {
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      await js('document.querySelector("' + login + '").focus()');
      await until('document.activeElement.matches("' + login + ':focus-visible")');
      assert.notEqual(await js('getComputedStyle(document.activeElement).outlineStyle'), 'none');
      await capture('private-registration');
    } finally { win.webContents.debugger.detach(); }
    await js("applySkin('soduwork-logo'); void 0");
    await click(login);
    await fillCredential('GATEWAY_KEY');
    await until('document.querySelector("[data-creation-dialogue=connector]")?.textContent.includes("自动注册未完成")');
    await choose('settings');
    await until('document.querySelector("[data-creation-field=issuer]")?.value === "https://login.invalid"');
    assert.ok(await js('document.querySelector("[data-creation-dialogue=connector]").textContent.includes("https://hub.invalid/callback")'));
    assert.deepEqual(await js('mailTest.calls.map(item => item.op)'), ['discover', 'discover', 'registration-denied']);
    assert.equal(await js('mailTest.leaked()'), false);
    assert.doesNotMatch(await js('JSON.stringify([submitted,localStorage,sessionStorage])'), /intranet\.invalid|provider-denied-fixture/);
    await choose('cancel');
    await js('mailTest.personal = false');
  }
  async function personalLoginFlow() {
    const choose = id => click('[data-creation-dialogue="connector"] [data-creation-choice="' + id + '"]');
    const before = await js('mailTest.personal = true; mailTest.privateBlocked = true; mailTest.calls.length = 0; submitted.length');
    await click('#nchatMore');
    await click('#nchatMorePop [data-create-kind="connector"]');
    await type('#nchatInput', '连接 https://catalog.invalid/mcp， #研发');
    await click('#nchatSend');
    await until('submitted.length === ' + (before + 1));
    assert.equal(await js('submitted.at(-1).text'), '连接「MCP」 #研发');
    await until('document.querySelector("[data-creation-field=endpoint]")?.value === "https://catalog.invalid/mcp"');
    await choose('next');
    await until('document.querySelector("[data-creation-dialogue=connector]")?.textContent.includes("内网连接尚未获准")');
    assert.doesNotMatch(await js('document.querySelector("[data-creation-dialogue=connector]").textContent'),
      /raw-error-fixture|授权设置|不使用网页登录/);
    await choose('retry');
    await choose('login');
    await type('[data-creation-field=website]', 'https://catalog.invalid/login');
    await choose('next');
    await until('document.querySelector("[data-creation-field=issuer]")?.value === "https://login.invalid"');
    await type('[data-creation-field=clientId]', 'project-reader');
    await type('[data-creation-field=header]', 'X-MCP-Key');
    await choose('next');
    await until('document.querySelector("[data-creation-choice=scope-0]")?.textContent.includes("projects.read")');
    assert.equal(await js('document.querySelector(".connector-login-preview")'), null);
    await choose('scope-0');
    await until('document.querySelector(".connector-login-preview")?.textContent.includes("catalog.invalid")');
    assert.doesNotMatch(await js('document.querySelector(".connector-login-preview").textContent'), /projects\.write/);
    const action = '.connector-login-actions .sw-btn-primary';
    assert.equal(await js('document.querySelector("' + action + '").textContent'), '登录并继续');
    assert.doesNotMatch(await js('document.querySelector(".connector-login-preview").textContent'), /预览原网站/);
    await js('window.oldLogin = document.querySelector("' + action + '"); void 0');
    await click('.connector-login-actions .sw-btn:not(.sw-btn-primary)');
    await until('document.querySelector("[data-creation-field=issuer]")?.value === "https://login.invalid"');
    assert.equal(await js('document.querySelector("[data-creation-choice=website]")'), null);
    await choose('next');
    await until('document.querySelector("' + action + '")?.checkVisibility()');
    await js('oldLogin.click(); delete window.oldLogin');
    assert.ok(await js('document.querySelector("[data-creation-choice=oauth]")?.checkVisibility()'));
    await capture('personal-login-preview');
    await choose('oauth');
    await fillCredential('GATEWAY_KEY');
    await choose('probe');
    await choose('save');
    await until('fixtureData.myMcpServers.personal.at(-1).oauth?.connectionId === "personal-grant"');
    assert.deepEqual(await js('mailTest.calls.map(item => item.op)'),
      ['discover', 'discover', 'discover', 'discover', 'discover', 'discover', 'authorize', 'browser', 'review', 'preflight', 'probe', 'save']);
    assert.equal(await js('mailTest.leaked() || !!document.querySelector(".connector-login-preview")'), false);
    assert.doesNotMatch(await js('JSON.stringify([submitted,localStorage,sessionStorage])'),
      /catalog\.invalid|self-attempt|personal-grant|project-reader|projects\.write/);
    assert.equal(await js('submitted.length'), before + 1);
    await js('mailTest.personal = false');
  }
  async function managedRenewalFlow() {
    const choice = id => '[data-creation-dialogue="connector"] [data-creation-choice="' + id + '"]';
    const before = await js('submitted.length');
    const original = await js('fixtureData.myMcpServers.personal.at(-1)');
    const fire = (id, renewing = true, row = original) => js('connectorWait.fire(' + JSON.stringify({ requestId: id, method: 'connector',
      expiresAt: Date.now() + 150000, kind: 'setup', renewing, setup: true, title: '重新登录并继续',
      label: row.name, reconnectId: row.id, tags: row.tags, provider: row.templateKey }) + ')');
    await js('connectorWait.listen(); mailTest.calls.length = 0');
    await fire('personal-key', false, await js('fixtureData.myMcpServers.personal.at(-2)'));
    await until('document.querySelector("[data-creation-choice=read]")');
    assert.equal(await js('document.querySelector("[data-creation-choice=oauth]")'), null);
    await click(choice('cancel'));
    await until('connectorWait.answers[0]?.action === "pause"');
    await js('connectorWait.answers.length = 0');
    await fire('preflight', false);
    await until('document.querySelector("[data-creation-choice=oauth]")');
    await click(choice('cancel'));
    await until('connectorWait.answers[0]?.action === "pause"');
    await fire('cancel-renewal');
    await until('document.querySelector("[data-creation-choice=oauth]")');
    await click(choice('cancel'));
    await until('connectorWait.answers[1]?.action === "cancel"');
    assert.deepEqual(await js('mailTest.calls'), []);
    await fire('renew');
    await until('document.querySelector("[data-creation-dialogue=connector]")?.innerText.includes("继续这次只读查询")');
    await capture('managed-renewal');
    await click(choice('oauth'));
    await until('connectorWait.answers[2]?.action === "connected"');
    assert.equal(await js('connectorWait.answers[2].id'), original.id);
    assert.deepEqual(await js('mailTest.calls.map(item => item.op)'), ['authorize', 'browser', 'preflight', 'probe', 'save']);
    assert.deepEqual(await js('fixtureData.myMcpServers.personal.at(-1)'),
      { ...original, oauth: { ...original.oauth, connectionId: 'project-renewed' } });
    assert.equal(await js('submitted.length'), before);
    assert.doesNotMatch(await js('JSON.stringify([submitted, connectorWait.answers, localStorage, sessionStorage, document.body.innerText])'),
      /project-attempt\.fixture|code_challenge|project-grant|project-renewed/);
    await js('connectorWait.fire(null); connectorWait.answers.length = 0');
    await until('!document.querySelector("[data-creation-dialogue]")');
  }
  async function ordinaryReadFlow() {
    const choice = id => '[data-creation-dialogue="connector"] [data-creation-choice="' + id + '"]';
    const before = await js('submitted.length');
    await js('connectorWait.google()');
    const fire = request => js('connectorWait.fire(' + JSON.stringify({ method: 'connector',
      expiresAt: Date.now() + 150000, ...request }) + ')');
    const select = { kind: 'select', title: '这次使用哪个连接？', options: [
      { key: '0', source: 'company', name: 'Orders', tags: ['生产'] },
      { key: '1', source: 'personal', name: 'Orders', tags: ['测试'] },
    ] };
    await type('#nchatInput', '保留这条草稿');
    await fire({ ...select, requestId: 'a' });
    await until('document.querySelector("[data-creation-choice=use-1]")?.innerText.includes("#测试")');
    assert.equal(await js('document.querySelector("[data-creation-choice=use-0]").classList.contains("primary")'), false);
    await capture('connector-selection');
    await click(choice('cancel'));
    await until('connectorWait.answers[0]?.action === "pause"');
    await fire({ ...select, requestId: 'b', paused: true, title: '已暂停连接' });
    await click(choice('resume'));
    await until('connectorWait.answers[1]?.action === "resume"');
    await fire({ ...select, requestId: 'c' });
    await click(choice('use-1'));
    await until('connectorWait.answers[2]?.key === "1"');
    await fire({ kind: 'setup', requestId: 'd', provider: 'google-drive', setup: true, tags: ['工作'],
      title: '连接 Google Drive 后继续' });
    await click(choice('oauth'));
    await until('connectorWait.answers[3]?.action === "connected"');
    assert.equal(await js('connectorWait.answers[3].id === fixtureData.myMcpServers.personal.at(-1).id'), true);
    const confirm = { kind: 'confirm', title: '确认发送邮件？', label: 'Gmail · 工作',
      preview: '收件人　customer@example.test\n主题　报价单\n\n<em>原样文本</em>' };
    await fire({ ...confirm, requestId: 'e' });
    await until('document.querySelector(".connector-preview")?.innerText.includes("customer@example.test")');
    assert.equal(await js('document.querySelector(".connector-preview em")'), null);
    await click(choice('cancel'));
    await until('connectorWait.answers[4]?.action === "cancel"');
    await fire({ ...confirm, requestId: 'f',
      preview: '发件人　sales@example.test\n收件人　customer@example.test\n主题　报价单\n\n您好，请确认本周的报价。' });
    await until('document.querySelector(".connector-preview")?.innerText.includes("sales@example.test")');
    await capture('connector-confirm');
    await click(choice('approve'));
    await until('connectorWait.answers[5]?.action === "approve"');
    const { sqlPreview } = require('../main/conversation/connector-sql-preview.cjs');
    const update = values => sqlPreview('mysql', 'database_change', {
      operation: 'update', table: 'orders', where: { id: 42 }, values,
    });
    const sql = update({ del_flag: 0 });
    assert.equal(sql, "UPDATE `orders`\nSET `del_flag` = 0\nWHERE `id` = 42;");
    const change = { kind: 'confirm', title: '确认修改记录？', label: 'MySQL · 测试', previewFormat: 'sql' };
    const warning = '请核对目标，注意触发器和外键级联。';
    await fire({ ...change, requestId: 'g', preview: warning + '\n\n' + sql });
    const statement = 'document.querySelector(".connector-sql pre.connector-preview")';
    await until(statement + '?.checkVisibility()');
    assert.equal(await js('document.querySelector(".connector-target").textContent'), change.label);
    assert.equal(await js('document.querySelector(".connector-warning").textContent'), warning);
    assert.equal(await js(statement + '.textContent'), sql);
    assert.equal(await js(statement + '.childElementCount'), 0);
    assert.match(await js('getComputedStyle(' + statement + ').fontFamily'), /monospace/);
    assert.equal(await js('getComputedStyle(' + statement + ').whiteSpace'), 'pre-wrap');
    await capture('connector-sql');
    await click(choice('approve'));
    await until('connectorWait.answers[6]?.action === "approve"');
    const long = update({ note: '<em>待核对</em>' + 'x'.repeat(4800) });
    await fire({ ...change, requestId: 'h', preview: long });
    await until(statement + '?.scrollHeight > ' + statement + '?.clientHeight');
    assert.equal(await js(statement + '.textContent'), long);
    assert.equal(await js(statement + '.childElementCount'), 0);
    win.webContents.debugger.attach();
    try {
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      const skins = await js('SkinRegistry.getSelectableSkins().map(item => item.id)');
      for (const id of [...skins, 'soduwork-logo']) {
        await js('applySkin(' + JSON.stringify(id) + ');void 0');
        assert.ok(await js(`(el => {
          el.focus({ focusVisible: true });
          const style = getComputedStyle(el);
          return document.activeElement === el && style.outlineStyle !== 'none' &&
            style.color !== style.backgroundColor && el.scrollWidth <= el.clientWidth + 1;
        })(${statement})`), id);
      }
    } finally { win.webContents.debugger.detach(); }
    await click(choice('cancel'));
    await until('connectorWait.answers[7]?.action === "cancel"');
    await fire({ kind: 'setup', requestId: 'i', provider: 'gmail', setup: true, tags: ['工作'],
      title: '连接 Gmail 后继续' });
    await click(choice('oauth'));
    await until('connectorWait.answers[8]?.action === "connected"');
    assert.equal(await js('fixtureData.myMcpServers.personal.at(-1).oauth.provider'), 'gmail');
    await js('connectorWait.fire(null)');
    await until('!document.querySelector("[data-creation-dialogue]")');
    assert.equal(await js('submitted.length'), before);
    assert.equal(await js('document.querySelector("#nchatInput").value'), '保留这条草稿');
    assert.deepEqual(await js('connectorWait.answers.map(row => row.requestId)'), ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']);
    await js('connectorWait.restoreDatabase(); void 0');
    assert.doesNotMatch(await js('JSON.stringify([submitted, localStorage, sessionStorage, connectorWait.answers, document.body.innerText])'),
      /"connectionId":"binding"|customer@example|<em>待核对|del_flag/);
  }
  async function qrFlow() {
    const choice = id => '[data-creation-dialogue="connector"] [data-creation-choice="' + id + '"]';
    await js(`(() => {
      let draft, serial = 0;
      window.qrTest = { discarded: [], status: 'pending' };
      window.soduWorkAPI.platformConnections = {
        async list(provider) { return { ok: true, items: draft?.provider === provider ? [draft] : [] }; },
        async create(provider, { tags }) {
          draft = { provider, tags, ok: true, installed: true, added: true, state: 'needs_auth',
            draft: true, connectionId: 'fixture-' + (++serial), draftToken: crypto.randomUUID() };
          return draft;
        },
        async discard(provider, target) {
          if (provider !== draft?.provider || target.connectionId !== draft.connectionId ||
              target.draftToken !== draft.draftToken) throw Error('Wrong draft');
          qrTest.discarded.push(provider);
          draft = undefined;
          return { ok: true };
        },
        async refresh(provider, target) {
          if (provider !== draft?.provider || target.connectionId !== draft.connectionId) throw Error('Wrong connection');
          if (qrTest.status === 'pending') return draft;
          const result = { ...draft, connected: true, state: 'connected', draft: false };
          if (qrTest.status === 'other') return { ...result, connectionId: 'other' };
          return result;
        },
      };
    })()`);
    for (const [name, provider] of [['飞书', 'feishu'], ['企业微信', 'wecom']]) {
      const count = await js('submitted.length');
      await js('qrTest.status = "pending"');
      await click('#nchatMore');
      await click('#nchatMorePop [data-create-kind="connector"]');
      await type('#nchatInput', '连接' + name + ' #财务');
      await click('#nchatSend');
      await click(choice('qr'));
      await click('#capPlatformClose');
      await until('qrTest.discarded.at(-1) === ' + JSON.stringify(provider));
      await click(choice('retry'));
      await click(choice('qr'));
      await until('document.querySelector("#capPlatformState")?.dataset.state === "needs_auth"');
      await js('qrTest.status = "other"');
      await click('#capPlatformCheck');
      await until('document.querySelector("#capPlatformState").dataset.state === "error"');
      assert.equal(await js('!!document.querySelector(".nbox .nplugin-chip")'), true);
      await js('qrTest.status = "verified"');
      await click('#capPlatformCheck');
      await until('document.querySelector("#capPlatformState").dataset.state === "connected"');
      await click('#capPlatformClose');
      await until('!document.querySelector(".nbox .nplugin-chip")');
      assert.equal(await js('submitted.length'), count + 1);
      assert.equal(await js('submitted.at(-1).plugins[0].pluginId'), 'local:mcp-studio');
      await type('#nchatInput', '用' + name + '查看今天的日程');
      await click('#nchatSend');
      await until('submitted.length === ' + (count + 2));
      assert.equal(await js('submitted.at(-1).clearPluginSelection && !submitted.at(-1).plugins.length'), true);
    }
    assert.deepEqual(await js('qrTest.discarded'), ['feishu', 'wecom']);
  }
  async function creatorFailureFlow() {
    async function submit(text, expected) {
      const count = await js('submitted.length');
      await type('#nchatInput', text);
      await click('#nchatSend');
      await until('submitted.length === ' + (count + 1));
      assert.equal(await js('submitted.at(-1).text'), text);
      assert.deepEqual(await js('submitted.at(-1).plugins.map(item => item.pluginId)'), expected);
    }
    await js(`(() => {
      const registry = SoduWorkCreatorRegistry, plugin = registry.get('plugin');
      window.hookTest = { notices: [], matches: 0, plans: 0 };
      window.petSay = text => hookTest.notices.push(text);
      registry.remove(plugin);
      registry.register({ ...plugin, matches() { hookTest.matches++; throw Error('private-hook-diagnostic'); } });
    })()`);
    await submit('整理上一条消息', []);
    assert.ok(await js('hookTest.matches > 0'));
    // The next creator must still match, and the old Hub's connection must remain reusable.
    await submit('连接「PostgreSQL」', [creators.connector.pluginId]);
    await click('[data-creation-choice="read"]');
    await until('document.querySelector("[data-creation-choice=reuse-0]")?.innerText.includes("周报库")');
    await click('[data-creation-choice="reuse-0"]');
    await until('document.querySelector("[data-creation-dialogue]")?.innerText.includes("已复用连接")');
    assert.deepEqual(await js('mailTest.calls.map(item => [item.op, item.id])'), [['probe', 'legacy-pg']]);
    await js(`(() => {
      const registry = SoduWorkCreatorRegistry, connector = registry.get('connector');
      registry.remove(connector);
      registry.register({ ...connector, plan() { hookTest.plans++; throw Error('private-hook-diagnostic'); } });
    })()`);
    await submit('连接「Gmail」', [creators.connector.pluginId]);
    await until('hookTest.notices.some(text => text.includes("创建助手不可用"))');
    assert.equal(await js('hookTest.plans'), 1);
    assert.equal(await js('!!document.querySelector("[data-creation-choice]")'), false);
    await click('.nbox .nplugin-chip button');
    await submit('接着讨论每周重点', []);
    await submit('创建技能', [creators.skill.pluginId]);
    await expectSentCreator('skill');
    await submit('修改一下介绍', []);
    assert.equal(await js('submitted.at(-1).clearPluginSelection'), true);
    await js('packageTest.publish("skill", false); packageTest.publish("skill", true)');
    await until('document.querySelector(".nplugin-draft[data-skill-package=true] [data-install-plugin-draft]")?.checkVisibility()');
    assert.deepEqual(await js('mailTest.calls.map(item => item.op)'), ['probe']);
    assert.doesNotMatch(await js('JSON.stringify([hookTest.notices, submitted, localStorage, sessionStorage, document.body.innerText])'),
      /private-hook-diagnostic/);
  }
  async function reloadDesk() {
    assert.deepEqual(await js('fixtureErrors'), []);
    await new Promise(resolve => {
      win.webContents.once('did-finish-load', resolve);
      win.webContents.reloadIgnoringCache();
    });
    await until('fixtureReady && document.querySelector("#cpInput")');
    await js('SoduWorkI18n.setLocale("zh-CN"); void 0');
  }
  async function installActionFlow(template, useNow) {
    await reloadDesk();
    const app = template === 'app';
    const reopen = async () => {
      await js('WorkspaceHost.open("create", { chatId: "thread" }); void 0');
      await until('NativeChat.sessionInfo()?.sessionId === "thread" && document.getElementById("nchatList")?.innerText.includes("整理周报")');
    };
    await js(`packageTest.simplePlugin(${JSON.stringify(template)}, ${JSON.stringify(creators.plugin)})`);
    await reopen();
    if (!app) await expectSentCreator('plugin');
    await js('packageTest.publish("plugin", false); packageTest.publish("plugin", true)');
    const review = '#nchatList [data-install-plugin-draft]';
    const preview = ['plugin-read', 'plugin-preview'];
    const keys = win.webContents.debugger;
    const press = async (key, windowsVirtualKeyCode) => {
      const event = { key, code: key, windowsVirtualKeyCode };
      await keys.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', ...event, text: key === 'Enter' ? '\r' : '' });
      await keys.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
    };
    if (!useNow) {
      await click(review);
      await until('document.activeElement.id === "capModalClose"');
      await js('applySkin("box-biz"); void 0');
      await until('getComputedStyle(document.getElementById("capLocalInstall")).backgroundImage.includes("linear-gradient")');
      const colors = await js(`(async () => {
        const button = document.getElementById('capLocalInstall');
        await Promise.all(button.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => {})));
        const probe = document.createElement('span');
        probe.style.color = 'var(--action-on-primary)';
        button.after(probe);
        const result = { actual: getComputedStyle(button).color, expected: getComputedStyle(probe).color };
        probe.remove();
        return result;
      })()`);
      assert.equal(colors.actual, colors.expected);
      keys.attach('1.3');
      try {
        for (const id of ['capLocalCancel', 'capLocalOnly', 'capLocalInstall', 'capModalClose']) {
          await press('Tab', 9);
          await until('document.activeElement.matches("#' + id + ':focus-visible")');
          if (id === 'capLocalInstall') await capture('plugin-install-gradient');
        }
        await press('Escape', 27);
      } finally { keys.detach(); }
      await until('document.getElementById("capModalLayer").hidden');
      assert.deepEqual(await js('packageTest.operations'), preview, 'Cancelling does not install the reviewed draft');
      await js('applySkin("soduwork-logo"); void 0');
      preview.push('plugin-read', 'plugin-preview');
    }
    await click(review);
    await until('document.querySelector("#capLocalInstall")?.checkVisibility()');
    assert.equal(await js('document.getElementById("capLocalOnly").innerText'), '仅安装');
    assert.equal(await js('document.getElementById("capLocalInstall").innerText'), app ? '安装并打开' : '安装并试用');
    assert.deepEqual(await js('packageTest.operations'), preview);
    if (useNow) await capture(template + '-install-options');
    await click(useNow ? '#capLocalInstall' : '#capLocalOnly');
    await until('document.getElementById("capModalLayer").hidden');
    const checkInstalled = async () => {
      await until('document.querySelector("#nchatList .nplugin-draft button:disabled")?.checkVisibility()');
      assert.deepEqual(await js('Array.from(document.querySelectorAll("#nchatList .nplugin-draft"), card => card.querySelector("button").innerText)'), ['已安装']);
      assert.equal(await js('!!document.querySelector("#nchatList [data-install-plugin-draft], [data-creation-dialogue=plugin]")'), false);
      assert.equal(await js('!!document.querySelector(".nbox .nplugin-chip")'), false);
      assert.equal(await js('NativeChat.sessionInfo()?.sessionId'), 'thread');
    };
    if (useNow && !app) {
      await until('document.querySelector(".cp-box .nplugin-chip > span")?.checkVisibility()');
      assert.equal(await js('document.querySelector(".cp-box .nplugin-chip > span").innerText'), '周报整理');
      assert.equal(await js('document.getElementById("cpInput").value'), '');
      assert.equal(await js('!!document.querySelector("[data-ask-user-question],.pis-sheet")'), false);
      await capture('plugin-installed-trial');
      await js('applySkin("box-biz"); void 0');
      await click('.cp-box .nplugin-chip.has-form');
      await until('document.activeElement.matches(".pis-sheet #pis-week")');
      assert.equal(await js('!!document.querySelector("[data-ask-user-question]")'), false);
      await until('getComputedStyle(document.querySelector(".pis-primary")).backgroundImage.includes("linear-gradient")');
      keys.attach('1.3');
      try {
        await press('Tab', 9);
        await until('document.activeElement.matches(".pis-foot [data-pis-close]:focus-visible")');
        await capture('plugin-input-editor-gradient');
        await press('Enter', 13);
      } finally { keys.detach(); }
      await until('!document.querySelector(".pis-sheet") && document.activeElement.id === "cpInput"');
      assert.equal(await js('submitted.length'), 1);
      await js('applySkin("soduwork-logo"); void 0');
      await type('#cpInput', '按项目汇总进度');
      assert.equal(await js('!!document.querySelector("[data-ask-user-question]")'), false);
      await click('#cpGo');
      await until('document.querySelector("dialog[open] [data-ask-input=week]")?.checkVisibility()');
      assert.equal(await js('!!document.querySelector(".cp-mid dialog,#nchatScroll dialog,.pis-sheet")'), false);
      const heading = 'getComputedStyle(document.querySelector("#cpTask .cp-hero")).visibility';
      assert.equal(await js(heading), 'hidden', 'a short question never overlaps part of the starter heading');
      await capture('plugin-missing-week');
      await click('[data-ask-action=cancel]');
      await until('!document.querySelector("[data-ask-user-question]") && document.activeElement.id === "cpInput"');
      assert.equal(await js(heading), 'visible');
      assert.equal(await js('document.getElementById("cpInput").value'), '按项目汇总进度');
      assert.equal(await js('submitted.length'), 1);
      await click('#cpGo');
      await until('document.querySelector("[data-ask-input=week]")?.checkVisibility()');
    } else {
      if (useNow) await until('packageTest.opened.length');
      await checkInstalled();
      await click('.ws-new-chat [data-view="create"]');
      await until('document.getElementById("cpInput")?.checkVisibility()');
    }
    assert.deepEqual(await js('packageTest.opened'), app && useNow ? [{ pluginId: 'local:weekly-report', contributionId: 'weekly' }] : []);
    await reopen();
    assert.equal(await js('!!document.querySelector("[data-ask-user-question]")'), false);
    await checkInstalled();
    assert.deepEqual(await js('packageTest.operations'), [...preview, 'plugin-read', 'plugin-install']);
    assert.equal(await js('submitted.length'), 1, 'Installing or trying must never submit a new message');
    assert.equal(await js('packageTest.leaked()'), false);
    await capture((useNow ? template : 'install-only') + '-installed-history');
    if (useNow && !app) {
      const sendTrial = async expectedDraft => {
        await js('WorkspaceHost.open("create", { newSession: true, pluginId: "local:weekly-report", pluginTrial: true }); void 0');
        await until('document.querySelector(".cp-box .nplugin-chip.has-form")?.checkVisibility()');
        assert.equal(await js('!!document.querySelector("[data-ask-user-question],.pis-sheet")'), false);
        assert.equal(await js('document.getElementById("cpInput").value'), expectedDraft);
        await click('#cpGo');
        await until('document.querySelector("[data-ask-input=week]")?.checkVisibility()');
      };
      await sendTrial('按项目汇总进度');
      await type('[data-ask-input=week]', 'fixture-week');
      await click('[data-ask-action=submit]');
      await until('submitted.length === 2 && NativeChat.sessionInfo()?.sessionId === "thread"');
      assert.equal(await js('!!document.querySelector("[data-ask-user-question]")'), false);
      assert.equal(await js('submitted[1].plugins[0].inputValues.week'), 'fixture-week');
      assert.equal(await js('submitted[1].text'), '按项目汇总进度');
      await sendTrial('');
      assert.equal(await js('submitted.length'), 2);
      await click('[data-ask-action=cancel]');
      await until('!document.querySelector("[data-ask-user-question]")');
      await click('.cp-box .nplugin-chip.has-form');
      await until('document.activeElement.matches(".pis-sheet #pis-week")');
      await type('#pis-week', 'manual-week');
      await click('.pis-sheet .pis-primary');
      await until('!document.querySelector(".pis-sheet") && document.activeElement.id === "cpInput"');
      assert.equal(await js('submitted.length'), 2, 'Saving the editor must not dispatch');
      await click('#cpGo');
      await until('submitted.length === 3 && NativeChat.sessionInfo()?.sessionId === "thread"');
      assert.equal(await js('!!document.querySelector("[data-ask-user-question]")'), false);
      assert.equal(await js('submitted[2].plugins[0].inputValues.week'), 'manual-week');
      assert.doesNotMatch(await js('submitted[2].text'), /manual-week/);
    }
  }
  async function upgradeFlow() {
    const connection = { id: 'legacy-pg', name: '周报库', templateKey: 'connector-postgres', enabled: true,
      connectionState: 'verified', type: 'stdio', command: 'soduwork-connector', args: ['postgres'],
      tags: ['财务', '周报'], env: { PG_HOST: '127.0.0.1', PG_PORT: '5433', PG_DATABASE: 'weekly', PG_USER: 'reader' } };
    const history = [{ text: '升级前的一条普通消息', submissionId: 'legacy-message', plugins: [], sentAt: Date.now() - 60000 }];
    const reopen = async (turns, seed = false) => {
      upgrade = { connection, history: turns, seed };
      await reloadDesk();
      await js('WorkspaceHost.open("create", { chatId: "thread" }); void 0');
      await until('NativeChat.sessionInfo()?.sessionId === "thread" && document.querySelector("#nchatList")?.innerText.includes("升级前的一条普通消息")');
      assert.equal(await js('submitted.length'), turns.length);
    };
    const routes = 'new Map(JSON.parse(localStorage.getItem("soduwork.creator.v1:" + SoduWorkAPI.taskStorageKey("ops"))))';
    await reopen(history, true);
    await expectChip('.nbox', 'skill');
    assert.equal(await js('document.getElementById("nchatInput").value'), '保留每周的重点事项');
    await capture('legacy-skill-draft');
    await click('#nchatSend');
    await until('submitted.length === 2');
    assert.equal(await js('submitted[1].text'), '保留每周的重点事项');
    assert.equal(await js('submitted[1].plugins[0]?.pluginId'), creators.skill.pluginId);
    assert.equal(await js('submitted[1].plugins[0]?.inputValues.operation'), 'improve');
    await expectSentCreator('skill');
    assert.equal(await js(routes + '.get("thread")?.exit'), true);
    assert.equal(await js(routes + '.get("other")?.kind'), 'plugin');
    // A new renderer must honor the exit despite the active skill in the last accepted turn.
    await type('#nchatInput', '继续普通对话');
    await reopen(await js('submitted'));
    await until('document.getElementById("nchatInput").value === "继续普通对话"');
    assert.equal(await js('!!document.querySelector(".nbox .nplugin-chip")'), false);
    await click('#nchatSend');
    await until('submitted.length === 3');
    assert.equal(await js('submitted[2].clearPluginSelection && !submitted[2].plugins.length'), true);
    assert.equal(await js('submitted[2].text'), '继续普通对话');
    await capture('legacy-ordinary-chat');
    await creatorFailureFlow();
    assert.ok(await js('SoduWorkCreatorRegistry.remove(SoduWorkCreatorRegistry.get("connector"))'));
    await js('WorkspaceHost.open("skills", {}); void 0');
    await click('[data-cap-tab="connections"]');
    const row = '[data-connection-key="personal:legacy-pg"]';
    await click(row + ' [data-connection-manage]');
    assert.match(await js('document.querySelector(' + JSON.stringify(row) + ').innerText'), /财务.*周报/s);
    const field = name => 'document.querySelector("[data-connector-field=' + name + ']")';
    await until(field('PG_HOST') + '?.checkVisibility()');
    assert.equal(await js(field('PG_HOST') + '.value'), '127.0.0.1');
    assert.equal(await js(field('PG_PORT') + '.value'), '5433');
    assert.equal(await js(field('DISABLE_TLS') + '.checked'), false, 'preserve implicit loopback plaintext');
    await capture('legacy-connector-editor');
    await click('#capModalCancel');
    assert.deepEqual(await js('fixtureData.myMcpServers.personal'), [connection]);
    assert.deepEqual(await js('mailTest.calls.map(item => item.op)'), ['probe']);
  }
  app.whenReady().then(async () => {
    fs.mkdirSync(out, { recursive: true });
    const plugins = require('../main/personal-plugins').catalog(app);
    const connectors = require('../../skills/mcp-studio/references/connectors.json').filter(item => ['gmail', 'postgres', 'mysql', 'mongodb', 'redis', 'google-drive'].includes(item.id));
    // This provider and its field names are absent from the shipped desktop catalog.
    connectors.push({ id: 'sampledb', name: 'SampleDB', category: '数据库',
      setup: { kind: 'database', parser: 'sampledb', schemes: ['sampledb'], host: 'SAMPLE_ENDPOINT',
        port: 'SAMPLE_PORT', database: 'SAMPLE_DB', user: 'SAMPLE_LOGIN',
        auth: { mode: 'required', password: 'SAMPLE_PASS' }, tls: { mode: 'enable', key: 'SAMPLE_SECURE' } },
      fields: ['SAMPLE_ENDPOINT', 'SAMPLE_PORT', 'SAMPLE_DB', 'SAMPLE_LOGIN', 'SAMPLE_PASS', 'SAMPLE_SECURE']
        .map(key => ({ key, required: true, secret: key === 'SAMPLE_PASS', type: key === 'SAMPLE_SECURE' ? 'boolean' : 'text' })),
      tools: [{ name: 'list_entries', readOnly: true }] });
    const orders = require('../main/conversation/connector-draft.cjs').prepare(Buffer.from(JSON.stringify({
      mcpServers: { Orders: { enabled: false, url: 'https://orders.invalid/mcp' } },
    })));
    const projects = require('../main/conversation/connector-draft.cjs').prepare(Buffer.from(JSON.stringify({
      mcpServers: { Projects: { type: 'http', enabled: false, url: 'https://projects.invalid/mcp', authHint: 'login',
        headers: { 'X-MCP-Key': '', Authorization: '' } } },
    })));
    assert.equal(projects.summary.authHint, 'login');
    for (const { pluginId, name } of Object.values(creators)) {
      assert.equal(plugins.find(item => item.builtIn && item.pluginId === pluginId)?.name, name);
    }
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (_request, cb) => cb({ cancel: true }));
    session.defaultSession.protocol.handle('file', request => {
      if (path.resolve(require('node:url').fileURLToPath(request.url.split('?')[0])) !== desk)
        return net.fetch(request.url, { bypassCustomProtocolHandlers: true });
      const html = read('desk.html').replace('<head>', '<head><script>' + read('e2e/fixtures/page-audit-api.js') + '</script>')
        .replace('<script src="desk-boot.js"></script>', '<script>fixtureInstallApi();(' + configure.toString() + ')(' +
          [plugins, connectors, orders, projects, upgrade].map(value => JSON.stringify(value).replace(/</g, '\\u003c')).join(',') +
          ');</script><script src="desk-boot.js"></script>');
      return new Response(html, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    });
    win = new BrowserWindow({ show: false, width: 1280, height: 840, useContentSize: true,
      webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false } });
    const openStarter = async () => {
      await win.loadFile(desk, { query: { panel: 'workspace', view: 'create' } });
      await until('fixtureReady && document.querySelector("#cpInput")');
      await js("SoduWorkI18n.setLocale('zh-CN'); void 0");
      await until('document.querySelector("#cpRecs .appsx-card")?.checkVisibility()');
    };
    await openStarter();
    if (process.env.SODUWORK_TEST_STARTER_RECS === '1') {
      const checkFit = async (sizes = [[900,560],[1180,700],[1550,960]]) => {
        for (const [w,h] of sizes) {
          win.setContentSize(w,h);
          await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
          const bounds = await js(`(() => {
            const box = document.querySelector('#cpTask .cp-starter-extras');
            const card = box.querySelector('.sw-rec-current,.appsx-card');
            const bar = box.querySelector('.sw-rec-bar') || card;
            const editor = document.querySelector('#cpTask .cp-box').getBoundingClientRect();
            const rec = box.querySelector('.cp-recs').getBoundingClientRect();
            if (Math.abs(editor.left-rec.left)>1 || Math.abs(editor.right-rec.right)>1) throw Error('Misaligned recommendation width');
            if (rec.top < editor.bottom-1 || bar.getBoundingClientRect().bottom > innerHeight+1)
              throw Error('Recommendations must fit below the composer and inside the window');
            const track = box.querySelector('.sw-rec-track')?.getBoundingClientRect();
            if (track) {
              const panel = box.closest('.cp-mid').getBoundingClientRect();
              for (const button of box.querySelectorAll('.sw-rec-arrow')) {
                const r = button.getBoundingClientRect();
                const x = r.left + r.width / 2, y = r.top + r.height / 2;
                if (r.left < panel.left-1 || r.right > panel.right+1 ||
                    (r.right > track.left+1 && r.left < track.right-1) ||
                    Math.abs(y-track.top-track.height/2)>1 || !button.contains(document.elementFromPoint(x,y)))
                  throw Error('Expected centered, clickable arrows outside the card track');
              }
            }
            return [box.clientHeight,box.scrollHeight,bar.getBoundingClientRect().bottom,
              box.getBoundingClientRect().bottom,card.clientHeight,card.scrollHeight];
          })()`);
          const [height,total,end,bottom,card,inside] = bounds;
          assert.ok(total<=height+1 && end<=bottom+1 && card>40 && inside<=card+1, JSON.stringify({w,h,bounds}));
        }
      };
      await checkFit();
      assert.equal(await js('document.querySelectorAll("#cpRecs .sw-rec-arrow").length'), 0);
      await js(`(() => {
        const base = fixtureData.pluginCatalog.items.at(-1);
        const rows = Array.from({length:14}, (_, i) => ({...base, pluginId: 'rec-' + i,
          permissions:{canUse:i!==12}}));
        fixtureData.pluginCatalog.items.push(...rows);
        fixtureData.composeRecommendations.items = rows.map((r,i)=>({
          targetId:r.pluginId, surface:i===13?'sidebar':'compose', kind:'app'
        }));
        window.dispatchEvent(new Event('soduwork-plugin-policy'));
      })()`);
      await until('document.querySelectorAll("#cpRecs .sw-rec-dot").length===12');
      for (const id of await js('SkinRegistry.getSelectableSkins().map(s=>s.id)')) {
        await js('applySkin('+JSON.stringify(id)+');void 0');
        await until('document.querySelector("#cpRecs .sw-rec-current").offsetWidth>200');
        assert.ok(await js('!document.querySelector("#cpRecs .sw-rec-play")'));
      }
      await checkFit();
      await js("applyFontScale('large');void 0");
      const draft = 'line\n'.repeat(18);
      await type('#cpInput', draft);
      await checkFit([[1040,680],[900,560]]);
      assert.equal(await js('document.querySelector("#cpInput").value'), draft);
      await js(`(() => {
        const input = document.querySelector('#cpInput');
        input.value = '';
        input.dispatchEvent(new Event('input', {bubbles:true}));
        applyFontScale('normal');
      })()`);
      await checkFit([[1180,700]]);
      await js('document.querySelector("#cpRecs .sw-rec-next").click()');
      assert.ok(await js('document.querySelector("#cpRecs .sw-rec-dot:nth-child(2)").ariaCurrent==="true"'));
      await js('fixtureData.composeRecommendations.items=[];Store.applyServerEvent({type:"plugins.recommendations"});void 0');
      await until('!document.querySelector("#cpRecs")');
      console.log('PASS: starter recommendation eligibility, skins, navigation and removal');
      win.destroy(); app.exit(0); return;
    }
    await longTextFlow();
    await openStarter();
    const welcome = await starterContent();
    assert.equal(welcome.length, 3, 'the ordinary starter shows its title, subtitle and recommendation');
    await capture('new-chat');
    await type('#cpInput', '普通草稿');
    await js(`(() => {
      const data = new DataTransfer(), picker = document.querySelector('#cpFile');
      data.items.add(new File(['sample'], 'original.txt', { type: 'text/plain' }));
      picker.files = data.files; picker.dispatchEvent(new Event('change'));
    })()`);
    await until('document.querySelector("#cpAtts").innerText.includes("original.txt")');
    for (const [tab, kind] of [['plugins', 'plugin'], ['connections', 'connector'], ['skills', 'skill']]) {
      await js("WorkspaceHost.open('skills', {}); void 0");
      await click('[data-cap-tab="' + tab + '"]');
      await click('#capAddButton');
      await expectChip('.cp-box', kind);
      assert.deepEqual(await starterContent(), welcome);
      assert.equal(await js('!!document.querySelector("[data-creation-guide]")'), false);
      assert.equal(await js('document.getElementById("cpInput").value'), '');
      assert.equal(await js('document.getElementById("cpAtts").innerText.includes("original.txt")'), false);
      assert.equal(await js('submitted.length'), 0);
      await capture(kind);
      if (kind === 'skill') break;
      if (kind === 'plugin') await type('#cpInput', '生成销售周报');
      await click('.cp-box .nplugin-chip button');
      assert.equal(await js('document.getElementById("cpInput").value'), '普通草稿');
      assert.ok(await js('document.getElementById("cpAtts").innerText.includes("original.txt")'));
    }
    await type('#cpInput', '整理会议纪要时，按负责人列出行动项和截止日期');
    assert.equal(await js('submitted.length'), 0);
    await click('#cpGo');
    await until('submitted.length === 1 && NativeChat.sessionInfo()?.sessionId === "thread"');
    const plugin = await js('submitted[0].plugins[0]');
    assert.equal(plugin.pluginId, creators.skill.pluginId);
    assert.equal(plugin.inputValues.operation, 'create');
    assert.equal(plugin.inputValues.target, 'soduwork');
    await expectSentCreator('skill');
    await type('#nchatInput', '再单独列出未认领事项');
    await click('#nchatSend');
    await until('submitted.length === 2');
    assert.equal(await js('submitted[1].clearPluginSelection && !submitted[1].plugins.length'), true);
    await capture('follow-up');
    // Explicit dismissal before sending must still exit creation mode.
    await click('#nchatMore');
    await click('#nchatMorePop [data-create-kind="skill"]');
    await expectChip('.nbox', 'skill');
    await click('.nbox .nplugin-chip button');
    await type('#nchatInput', '普通消息');
    await click('#nchatSend');
    await until('submitted.length === 3');
    assert.equal(await js('submitted[2].clearPluginSelection && !submitted[2].plugins.length'), true);
    await click('#nchatMore');
    await click('#nchatMorePop [data-create-kind="connector"]');
    await expectChip('.nbox', 'connector');
    await type('#nchatInput', '连接测试订单服务');
    await click('#nchatSend');
    await until('submitted.length === 4');
    assert.deepEqual(await js('submitted[3].plugins.map(row => row.pluginId)'), [creators.connector.pluginId]);
    await click('#nchatMore');
    await until('document.querySelectorAll("#nchatMorePop [data-creation-platform]").length === 3');
    await click('#nchatMore');
    await click('.nbox .nplugin-chip button');
    await click('#nchatMore');
    await click('#nchatMorePop [data-create-kind="plugin"]');
    await expectChip('.nbox', 'plugin');
    await type('#nchatInput', '生成销售周报');
    await click('#nchatSend');
    await until('submitted.length === 5');
    assert.deepEqual(await js('submitted[4].plugins.map(row => row.pluginId)'), [creators.plugin.pluginId]);
    await expectSentCreator('plugin');
    await gmailFlow();
    await packageFlow('plugin');
    await packageFlow('skill');
    await customConnectorFlow();
    await databaseFlow();
    await jdbcFlow();
    await mongoFlow();
    await databaseTlsFlow();
    await databaseWriteFlow();
    await catalogDatabaseFlow();
    await managedConnectorFlow();
    await customLoginFlow();
    await managedRenewalFlow();
    await previewRedirect();
    await privateRegistrationFlow();
    await personalLoginFlow();
    await qrFlow();
    await ordinaryReadFlow();
    await click('.ws-new-chat [data-view="create"]');
    await until('document.querySelector("#cpInput").value === "普通草稿"');
    assert.ok(await js('document.getElementById("cpAtts").innerText.includes("original.txt")'));
    await trySkill(welcome);
    await pastedMySqlFlow();
    await firstConnectorFlow();
    await pickerConnectorFlow();
    await installActionFlow('method', false);
    await installActionFlow('method', true);
    await installActionFlow('app', true);
    await upgradeFlow();
    assert.deepEqual(await js('fixtureErrors'), []);
    console.log('PASS: creator entries, drafts, continuation, Gmail, custom MCP, managed connectors, policy retry and login, private website preview, self-service login, plugin setup, skill installation and trial, database, JDBC conflict, explicit TLS retry, QR checks, legacy sessions, connection reuse and creator failures');
    win.destroy(); app.exit(0);
  }).catch(async error => {
    console.error(error);
    if (win) {
      console.error(await js('[fixtureErrors, document.body.innerText.slice(-850)]').catch(() => []));
      await capture('failure').catch(() => {});
    }
    app.exit(1);
  });
}
