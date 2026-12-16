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
  function configure(items, connectors, orders) {
    const api = window.soduWorkAPI.conversationSession;
    const recommended = { pluginId: 'fixture-weekly', name: '周报工具', enabled: true, template: 'app',
      ui: { contributions: [{ slot: 'workspace.navigation' }] } };
    window.fixtureData.pluginCatalog = { items: [...items, recommended] };
    window.fixtureData.composeRecommendations = { items: [{ targetId: recommended.pluginId }] };
    window.fixtureData.capabilityCatalog.mcpTemplates = connectors.map(item => ({
      key: 'connector-' + item.id, name: item.name, configurable: true, connectionFields: item.fields, tools: item.tools,
      template: { type: 'stdio', command: 'soduwork-connector', args: [item.id] },
    }));
    const account = window.fixtureData.myMcpServers = { personal: [], company: [], enabledCompany: [] };
    const credential = crypto.randomUUID();
    let receipt, requestedKey, databaseAttempts = 0;
    const calls = [];
    window.mailTest = {
      calls,
      leaked: () => JSON.stringify([submitted, fixtureCalls, document.body.innerText, localStorage, sessionStorage,
        [...document.querySelectorAll('input,textarea')].map(input => input.value)]).includes(credential),
    };
    window.soduWorkAPI.connectorSecrets = {
      async open({ fields }) {
        requestedKey = fields[0].key;
        calls.push({ op: 'open', keys: fields.map(field => field.key) });
        receipt = crypto.randomUUID();
        return { ok: true, id: receipt };
      },
      async read(id) {
        if (!receipt || receipt !== id) return { ok: false };
        calls.push({ op: 'read' });
        receipt = null;
        return { ok: true, values: { [requestedKey]: credential } };
      },
      async cancel(id) {
        if (receipt && receipt === id) { calls.push({ op: 'cancel' }); receipt = null; }
        return { ok: true };
      },
    };
    // Bypass the generic fixture recorder, which otherwise records every API argument.
    const record = (op, spec) => calls.push({ op, target: spec.approvedTarget, id: spec.id,
      correctValue: spec.env?.[requestedKey] === credential, writes: spec.env?.ALLOW_WRITES, tools: spec.enabledTools });
    Object.assign(window.SoduWorkAPI, {
      async preflightMyMcpServer(spec) {
        record('preflight', spec);
        return { ok: true, target: spec.approvedTarget };
      },
      async probeMyMcpServer(spec) {
        record('probe', spec);
        if (spec.templateKey === 'connector-postgres') {
          databaseAttempts++;
          if (databaseAttempts === 1) return { ok: true, connectionState: 'configured', authenticationTested: false };
          if (databaseAttempts === 2) return { ok: false, connectionState: 'needs_auth', error: credential };
          if (spec.env.PG_PASSWORD !== credential || spec.env.PG_PORT !== '5432' || spec.env.DISABLE_TLS !== 'false' ||
              spec.env.ALLOW_WRITES !== 'false' || spec.enabledTools.includes('insert_row')) throw Error('Wrong database request');
          return { ok: true, connectionState: 'verified', connectivityTested: true, authenticationTested: true,
            target: spec.approvedTarget };
        }
        return { ok: true, authenticationTested: true, target: spec.approvedTarget };
      },
      async saveMyMcpServer(spec) {
        record('save', spec);
        account.personal.push({ name: spec.name, id: spec.id, enabled: spec.enabled, templateKey: spec.templateKey, tags: spec.tags });
        return { ok: true, ...account };
      },
    });
    window.fixtureData.myModels = { usable: [{ name: 'test-model', label: 'Test model' }], defaultModel: 'test-model' };
    const accessControl = { supported: true, modes: ['standard', 'readonly', 'full'], schema: 'soduwork.access-policy/v1' };
    const runtimes = [{ id: 'pi', displayName: 'Pi', modelMode: 'managed', accessControl }];
    api.runtimes = async () => ({ ok: true, runtimes, availableRuntimes: runtimes, missing: [] });
    api.probe = async () => ({ ok: true, accessControl });
    window.submitted = [];
    const snapshot = () => ({ status: 'idle', activePlugins: submitted.at(-1)?.plugins.map(p => p.pluginId) || [],
      messages: submitted.flatMap(turn => {
        const reply = turn.text.includes('Gmail') ? '请确认希望授予 Gmail 的访问权限。' : 'OK';
        return [{ role: 'user', text: turn.text, plugins: turn.plugins, submissionId: turn.submissionId, sentAt: turn.sentAt },
          { role: 'assistant', done: true, text: reply, blocks: [{ kind: 'text', text: reply, done: true }] }];
      }) });
    api.open = async () => ({ ok: true, ref: 'local', sessionId: 'thread', adapterId: 'pi', accessControl,
      model: { name: 'test-model', id: 'test-model' }, snapshot: snapshot() });
    api.snapshot = async () => ({ ok: true, snapshot: snapshot() });
    api.send = async (ref, text, files, turn) => {
      submitted.push({ ref, text, ...turn }); return { ok: true, accepted: true, snapshot: snapshot() };
    };
    api.startFirstSend = async request => {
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
    window.soduWorkAPI.personalPlugins.connectionDraft = async (id, checksum, name) =>
      id === installed.pluginId && checksum === installed.checksum && name === 'Orders'
        ? { ok: true, name, text: orders.text } : { ok: false };
    const skill = { name: 'weekly-summary', checksum: 'c'.repeat(64), hasScripts: true, fileCount: 2 };
    api.onEvent = listener => { listeners.add(listener); return () => listeners.delete(listener); };
    api.outputs = async () => ({ ok: true, artifacts: structuredClone(artifacts) });
    api.connectorDraft = async (ref, target, revision) => {
      const item = artifacts.find(row => row.artifactId === target);
      if (ref !== 'local' || !item?.connectorDraft || item.versionHash !== revision) return { ok: false };
      operations.push('connector-read');
      return { ok: true, name: item.connectorDraft.name, text: orders.text };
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
    Object.assign(window.SoduWorkAPI, {
      async preflightPluginDraft(body) {
        if (body.instructions !== marker) throw Error('Wrong plugin payload');
        operations.push('plugin-preview');
        return { ok: true, manifest: body, capabilities: { runtime: ['files'], network: true } };
      },
      async createPluginDraft(body) {
        if (body.instructions !== marker) throw Error('Wrong plugin payload');
        operations.push('plugin-install');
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
        await assertSkill(file);
        operations.push('skill-upload');
        return { ok: true, skill, checks: [{ key: 'scripts', ok: false }] };
      },
      async importMySkill(file) {
        await assertSkill(file);
        operations.push('skill-install');
        return { ok: true, skill, enabled: true };
      },
    });
    window.packageTest = {
      operations,
      publishConnection() {
        const versionId = '3'.repeat(64);
        artifacts.push({ artifactId: 'version:' + versionId, versionId, versionHash: '4'.repeat(64),
          archivedReadOnly: true, name: 'mcp-config.json', relative: 'outputs/connector-v1/mcp-config.json',
          turnId: 'turn:orders', userMessageIndex: snapshot().messages.length - 2, connectorDraft: orders.summary,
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
        for (const listener of listeners) listener({ ref: 'local', kind: ready ? 'plugin-validation' : 'settled',
          snapshot: snapshot() });
      },
    };
  }
  let win;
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
    await click('#cpGo');
    await until('submitted.length === ' + (before + 1));
    assert.deepEqual(await js('submitted.at(-1).skills'), ['trial-skill']);
    assert.equal(await js('submitted.at(-1).text'), '整理这份测试记录');
    assert.deepEqual(await js('submitted.at(-1).plugins'), []);
    await click('.ws-new-chat [data-view="create"]');
    await until('document.getElementById("cpInput").value === "普通草稿"');
    assert.ok(await js('document.getElementById("cpAtts").innerText.includes("original.txt")'));
  }
  async function gmailFlow() {
    const choice = key => '[data-creation-dialogue] [data-creation-choice="' + key + '"]';
    await click('.nbox .nplugin-chip button');
    await click('#nchatMore');
    await click('#nchatMorePop [data-create-kind="connector"]');
    await type('#nchatInput', '连接「Gmail」');
    await click('#nchatSend');
    await until('submitted.length === 6');
    assert.equal(await js('submitted.at(-1).plugins[0].pluginId'), 'local:mcp-studio');
    await click(choice('read'));
    await click(choice('file'));
    await until('document.querySelector("[data-creation-choice=ready]")?.checkVisibility()');
    await click(choice('cancel'));
    await until('mailTest.calls.some(row => row.op === "cancel")');
    assert.deepEqual(await js('mailTest.calls.map(row => row.op)'), ['open', 'cancel']);
    assert.equal(await js('fixtureData.myMcpServers.personal.length'), 0);
    await js('mailTest.calls.length = 0');
    await type('#nchatInput', '连接「Gmail」');
    await click('#nchatSend');
    await until('submitted.length === 7');
    assert.equal(await js('submitted.at(-1).plugins[0].pluginId'), 'local:mcp-studio');
    await until('document.querySelector("[data-creation-choice=read]")?.checkVisibility()');
    await capture('gmail-permissions');
    await click(choice('read'));
    await click(choice('file'));
    await until('mailTest.calls.some(row => row.op === "open")');
    assert.deepEqual(await js('mailTest.calls'), [{ op: 'open', keys: ['GOOGLE_ACCESS_TOKEN'] }]);
    await until('document.querySelector("[data-creation-choice=ready]")?.checkVisibility()');
    await capture('gmail-file');
    await type('#nchatInput', '已填写');
    await click('#nchatSend');
    await until('mailTest.calls.some(row => row.op === "read")');
    assert.equal(await js('document.querySelector("#nchatInput").value'), '');
    assert.equal(await js('submitted.length'), 7, 'local replies stay out of model prompts');
    assert.equal(await js('mailTest.leaked()'), false);
    await click(choice('probe'));
    await until('document.querySelector("[data-creation-choice=save]")?.checkVisibility()');
    assert.deepEqual(await js('mailTest.calls.map(row => row.op)'), ['open', 'read', 'preflight', 'probe']);
    await capture('gmail-confirm');
    await click(choice('save'));
    await until('mailTest.calls.some(row => row.op === "save")');
    await capture('gmail-saved');
    const calls = await js('mailTest.calls.slice(2)');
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
    await publish(false);
    const card = '.nmsg.ai[data-delivery-current=true][data-delivery-final=true] .nplugin-draft[data-skill-package=' + skill + ']';
    await until('document.querySelector("' + card + '")');
    assert.deepEqual(await calls(), []);
    await publish(true);
    if (skill) {
      await until(dialog + '?.innerText.includes("完整技能包")');
      assert.deepEqual(await calls(), ['skill-read'], 'upload needs consent');
      await click(choice('preflight'));
    }
    await until(dialog + '?.querySelector("[data-creation-choice=install]")?.checkVisibility()');
    assert.equal(await js('document.querySelector("' + card + '")?.checkVisibility()'), false);
    assert.match(await js(dialog + '.innerText'), skill ? /包含脚本/ : /网络访问/);
    const preview = skill ? ['skill-read', 'skill-read', 'skill-upload'] : ['plugin-read', 'plugin-preview'];
    assert.deepEqual(await calls(), preview);
    await capture(kind + '-review');
    if (skill) {
      await type('#nchatInput', '安装并启用');
      await click('#nchatSend');
    } else await click(choice('install'));
    await until(dialog + '?.innerText.includes("' + (skill ? '技能已安装并启用' : '插件已安装到本机') + '")');
    if (!skill) {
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
    assert.equal(await js('document.querySelector("#nchatInput").checkVisibility() && !document.querySelector(".cap-modal")'), true);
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
    await js('mailTest.calls.length = 0; packageTest.publishConnection()');
    await until('document.querySelector("[data-creation-dialogue=connector]")?.innerText.includes("orders.invalid")');
    assert.deepEqual(await js('mailTest.calls'), []);
    await click(choice('read'));
    await click(choice('probe'));
    await click(choice('save'));
    await until('mailTest.calls.some(call => call.op === "save")');
    for (const call of await js('mailTest.calls')) assert.equal(call.target, 'https://orders.invalid/mcp');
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
    await send('db.example.invalid');
    await click(choice('default'));
    await send('sample_orders');
    await send('reader');
    await click(choice('no'));
    await click(choice('file'));
    await click(choice('ready'));
    await click(choice('probe'));
    await until(guide + '?.innerText.includes("没有收到数据库实测结果")');
    assert.equal(await js(guide + '.querySelector("[data-creation-choice=save]")'), null);
    await click(choice('retry'));
    await until(guide + '?.innerText.includes("数据库认证失败")');
    assert.equal(await js('mailTest.leaked() || mailTest.calls.some(row => row.op === "save")'), false);
    await click(choice('retry'));
    await until(guide + '?.innerText.includes("数据库连接和账号验证通过")');
    await until(guide + '?.innerText.includes("#华东 #生产 #订单")');
    await click(choice('tags'));
    await send('华东，生产，财务，华东');
    await until(guide + '?.innerText.includes("#华东 #生产 #财务")');
    await capture('database-confirm');
    await click(choice('save'));
    await until('fixtureData.myMcpServers.personal.at(-1).templateKey === "connector-postgres"');
    assert.deepEqual(await js('fixtureData.myMcpServers.personal.at(-1).tags'), ['华东', '生产', '财务']);
    assert.equal(await js('mailTest.calls.filter(row => row.op === "save").length'), 1);
    assert.equal(await js('submitted.length'), 11);
    assert.equal(await js('mailTest.leaked()'), false);
    assert.doesNotMatch(await js('JSON.stringify([submitted,localStorage,sessionStorage])'), /sample_orders|db\.example\.invalid/);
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
  app.whenReady().then(async () => {
    fs.mkdirSync(out, { recursive: true });
    const plugins = require('../main/personal-plugins').catalog(app);
    const connectors = require('../../skills/mcp-studio/references/connectors.json').filter(item => ['gmail', 'postgres'].includes(item.id));
    const orders = require('../main/conversation/connector-draft.cjs').prepare(Buffer.from(JSON.stringify({
      mcpServers: { Orders: { enabled: false, url: 'https://orders.invalid/mcp' } },
    })));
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
          [plugins, connectors, orders].map(value => JSON.stringify(value).replace(/</g, '\\u003c')).join(',') +
          ');</script><script src="desk-boot.js"></script>');
      return new Response(html, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    });
    win = new BrowserWindow({ show: false, width: 1280, height: 840, useContentSize: true,
      webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false } });
    await win.loadFile(desk, { query: { panel: 'workspace', view: 'create' } });
    await until('fixtureReady && document.querySelector("#cpInput")');
    await js("SoduWorkI18n.setLocale('zh-CN'); void 0");
    await until('document.querySelector("#cpRecs .appsx-card")?.checkVisibility()');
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
    await expectChip('.nbox', 'skill');
    await type('#nchatInput', '再单独列出未认领事项');
    await click('#nchatSend');
    await until('submitted.length === 2');
    assert.equal(await js('submitted[1].plugins[0].pluginId'), 'local:skill-studio');
    await capture('follow-up');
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
    await gmailFlow();
    await packageFlow('plugin');
    await packageFlow('skill');
    await customConnectorFlow();
    await databaseFlow();
    await qrFlow();
    await click('.ws-new-chat [data-view="create"]');
    await until('document.querySelector("#cpInput").value === "普通草稿"');
    assert.ok(await js('document.getElementById("cpAtts").innerText.includes("original.txt")'));
    await trySkill(welcome);
    assert.deepEqual(await js('fixtureErrors'), []);
    console.log('PASS: creator entries, drafts, continuation, Gmail, custom MCP, plugin setup, skill installation and trial, database and QR checks');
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
