'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createDesktopHost } = require('./desktop-host.cjs');
const { createPiSessionBridge } = require('./agent-runtime/pi-session-bridge');
const capabilities = require('./desktop-plugins/capability-service.cjs');
const dsh = require('./desktop-plugins/dsh-plugins.cjs');
const personal = require('./personal-plugins');
const grants = require('./pi-session/plugin-grant');
const leases = require('../../skills/mcp-tools/scripts/lease-file.cjs');

function actor(uid = 'sample') {
  const iat = Math.floor(Date.now() / 1000) - 10;
  const claims = { typ: 'device', cid: 'sample-client', uid, iat, exp: iat + 3600 };
  return { hub: 'https://hub.invalid', clientId: claims.cid,
    session: Buffer.from(JSON.stringify(claims)).toString('base64url') + '.' + 'a'.repeat(64) };
}

function setup(t, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-dsh-turn-'));
  const app = { getPath: () => dir };
  const desktop = createDesktopHost();
  const bridge = createPiSessionBridge({ context: desktop.context,
    sessionModule: { open() { assert.fail('no model'); }, probe() { assert.fail('no probe'); } } });
  const observed = [];
  desktop.mount((_ctx, plugins) => {
    capabilities.register(plugins);
    require('./desktop-plugins/ui-extensions.cjs').register(plugins);
    dsh.register(plugins, { app, locate: () => dir, createProcess() {
      observed.push('start');
      return { call(method, params) { observed.push(method); return { example: params }; },
        dispose() { observed.push('stop'); } };
    }, ...options });
    require('./desktop-plugins/dsh-ui.cjs').register(plugins);
  });
  t.after(async () => {
    await desktop.close(() => bridge.dispose());
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const identity = actor();
  const live = { identity, adapterId: 'pi' };
  function open(adapterId = 'pi', extra) {
    live.adapterId = adapterId;
    return grants.resolve({ app, ref: 'test', pluginIds: [dsh.ID], identityOf: () => live.identity,
      dshTurn: { identity, adapterId, isCurrent: () => live.adapterId === adapterId }, ...extra });
  }
  return { desktop, app, open, observed, live, bridge };
}

function client(grant) {
  const server = leases.load(grant.configFile).servers[grants.SERVER_NAME];
  assert.equal(grant.redact(server.headers.Authorization).includes(server.headers.Authorization), false);
  return async (tool, args = {}, name = dsh.NAME) => {
    const response = await fetch(server.url, { method: 'POST', headers: server.headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: tool ? 'plugin_mcp_call' : 'plugin_mcp_list', arguments: { server: name, tool, arguments: args } } }) });
    if (!response.ok) return { denied: true };
    return JSON.parse((await response.json()).result.content[0].text);
  };
}

test('a DSH turn stops at a native segment change, task binding, goal, or read-only boundary', async () => {
  const base = { ref: 'chat', adapterId: 'codex', nativeSessionId: 'first' };
  for (const change of [{ nativeSessionId: 'second' }, { adapterId: 'pi' }, { taskIds: ['task'] },
    { taskRef: 'task' }, { usageSourceType: 'automation' }, { intent: 'goal' }, { readOnly: true }]) {
    const handle = { ...base };
    const turn = require('./desktop-plugins/dsh-turn.cjs').bind({ get: () => handle }, handle, actor());
    assert.equal(turn.isCurrent(), true);
    Object.assign(handle, change);
    assert.equal(turn.isCurrent(), false);
  }
  let grants = 0;
  const opts = { readOnly: true, resolvePlugins() { grants++; } };
  const result = await require('./pi-session/plugin-turn').authorize(opts, {}, [dsh.ID]);
  assert.equal(result.ok, false);
  assert.equal(grants, 0);
});

test('a portable DSH provider uses the current Agent catalog and one scoped MCP grant per turn', async t => {
  const { app, desktop, open, observed, live, bridge } = setup(t);
  const service = desktop.context.get('soduWorkCapabilities');
  assert.equal(personal.get(app, dsh.ID).builtIn, true);
  assert.deepEqual(observed, []);
  for (const id of ['pi', 'codex', 'claude-acp', 'dsh']) {
    assert.equal(bridge.registry.describe(id).id, id);
    assert.equal(service.list({ source: 'dsh', adapterId: id }).length, 3);
    const { grant, items } = await open(id);
    assert.equal(items[0].pluginId, dsh.ID);
    assert.deepEqual(grant.servers, [dsh.NAME]);
    const invoke = client(grant);
    const before = observed.length;
    assert.equal((await invoke()).tools.length, 3);
    assert.equal((await invoke('table.read', {}, 'unknown')).denied, true);
    assert.equal((await invoke('other')).denied, true);
    assert.equal(observed.length, before);
    assert.deepEqual(await invoke('table.read', { text: 'a,b' }), { example: { text: 'a,b' } });
    live.adapterId = 'other';
    assert.equal((await invoke('table.read')).denied, true);
    grant.cleanup();
    assert.equal(fs.existsSync(leases.location(grant.configFile)), false);
  }
  assert.deepEqual(observed, ['start', ...Array(4).fill('table.read')]);
  await assert.rejects(open('missing'), /底座/);
  await assert.rejects(open('pi', { appContext: {} }), /普通会话/);
  await assert.rejects(open('pi', { pluginIds: [dsh.ID, 'other'] }), /单独/);
  await assert.rejects(open('pi', { dshTurn: null }), /普通会话/);
});

test('account changes, plugin reload, provider shutdown and missing installations fail closed', async t => {
  const { desktop, open, app, observed, live } = setup(t);
  const { grant } = await open();
  const invoke = client(grant);
  await invoke('table.read', { text: 'a,b' });
  live.identity = actor('other-account');
  assert.equal((await invoke('table.read')).denied, true);
  const plugins = desktop.plugins;
  plugins.setEnabled('capability-service', false);
  await plugins.idle();
  assert.equal(dsh.current(app), undefined);
  assert.equal(fs.existsSync(leases.location(grant.configFile)), false);
  assert.deepEqual(observed, ['start', 'table.read', 'stop']);
  grant.cleanup();
  plugins.setEnabled('capability-service', true);
  plugins.configure('dsh-plugins', { tools: ['table.read'] });
  await plugins.idle();
  live.identity = actor();
  const next = await open();
  const fresh = client(next.grant);
  assert.deepEqual((await fresh()).tools.map(item => item.name), ['table.read']);
  assert.equal((await fresh('skills.list')).denied, true);
  plugins.reload('dsh-plugins');
  await plugins.idle();
  assert.equal(fs.existsSync(leases.location(next.grant.configFile)), false);
  const missing = setup(t, { locate: () => undefined });
  await assert.rejects(missing.open(), /未安装/);
  assert.equal(missing.observed.length, 0);
});

test('a per-bundle selection exposes only its live tools and cannot fall back to the shared DSH grant', async t => {
  const market = require('./desktop-plugins/dsh-market.cjs');
  const create = market.createMarket;
  const identity = actor(), login = new AbortController();
  const first = '@sample/alpha', second = '@sample/beta';
  const installed = [first, second].map(name => ({ name, version: '1.0.0', enabled: true }));
  const tools = [['hello', first], ['other', second], ['unowned']].map(([name, pluginName]) =>
    ({ name, pluginName, pluginVersion: '1.0.0', description: 'Fixture', inputSchema: { type: 'object' } }));
  const approvals = [];
  t.mock.method(market, 'createMarket', options => create({ ...options, spawn: async ({ native }) => ({
    async call(action, args) {
      if (!native && action === 'status') return { installed };
      if (!native && action === 'resolve') throw Object.assign(Error(), { code: 'DSH_INDEX_STALE' });
      if (native && action === 'start') return tools;
      if (native && action === 'invoke') return { value: args.name };
      assert.fail(action);
    },
    async close() {},
  }) }));
  const { app, open, observed, live, desktop } = setup(t, {
    auth: { identity: () => identity, requestAdmission: () => ({ identity, signal: login.signal }) },
    confirm(action, data) { if (action === 'invoke') approvals.push(data.name); return true; },
  });
  fs.writeFileSync(path.join(app.getPath('userData'), 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.0.0' }));
  const adapter = dsh.current(app);
  assert.deepEqual((await adapter.manage('status')).selections, []);
  const { selections } = await adapter.manage('start');
  assert.deepEqual(selections.map(s => s.pluginName), [first, second]);
  assert.deepEqual((await adapter.manage('status')).selections, selections);
  const selected = selections[0].pluginId;
  const pluginIds = [selected];
  assert.ok(selected.startsWith('local:soduwork-dsh-scope-'));
  assert.notEqual(selected, selections[1].pluginId);
  assert.equal(personal.get(app, selected).name, selections[0].name);
  const ipc = new Map();
  const ipcMain = { handle: (name, fn) => ipc.set(name, fn) };
  personal.install({ app, ipcMain });
  const senderFrame = { url: require('node:url').pathToFileURL(path.resolve(__dirname, '../desk.html')).href };
  const sender = { mainFrame: senderFrame };
  require('./desktop-plugins/dsh-market-ipc.cjs').install({
    app, ipcMain, context: desktop.context, workspace: () => ({ webContents: sender }),
  });
  const status = async () => (await ipc.get('dsh-extension-request')({ sender, senderFrame }, 'status')).data;
  const snapshot = await status();
  assert.equal('selections' in snapshot, false);
  assert.deepEqual(snapshot.panels.map(p => p.action.pluginId), selections.map(s => s.pluginId));
  assert.deepEqual(snapshot.panels[0].tools, [{ name: 'extension.hello', description: 'Fixture' }]);
  desktop.plugins.setEnabled('dsh-ui', false);
  await desktop.plugins.idle();
  assert.deepEqual((await status()).panels, []);
  assert.deepEqual(adapter.selections(), selections);
  desktop.plugins.setEnabled('dsh-ui', true);
  await desktop.plugins.idle();
  assert.deepEqual((await status()).panels, snapshot.panels);
  const catalog = () => ipc.get('personal-plugin-list')(null, { includeDisabled: true });
  const { items: library, dshSelections: choices } = await catalog();
  assert.deepEqual(library.filter(row => dsh.isSelection(row.pluginId)).map(row => row.pluginId), [dsh.ID]);
  assert.deepEqual(personal.catalog(app, true).filter(row => dsh.isSelection(row.pluginId)).map(row => row.pluginId), [dsh.ID]);
  assert.deepEqual(choices.map(row => row.pluginId), selections.map(row => row.pluginId));
  assert.ok(choices.every(row => row.builtIn && row.conversationUse.available && !row.entrypoints.automation));
  assert.deepEqual(personal._read(app).plugins, []);
  assert.deepEqual(personal.pruneUnavailableInherited(app, pluginIds), pluginIds);
  assert.equal(dsh.unavailableSelection(app, pluginIds), false);
  await assert.rejects(open('pi', { pluginIds: [selected + 'x'] }), /DSH 扩展.*重新选择/);
  await assert.rejects(open('pi', { pluginIds: [selected, dsh.ID] }), /单独/);
  await assert.rejects(open('pi', { pluginIds, dshTurn: null }), /普通会话/);
  const restricted = await require('./pi-session/plugin-turn').authorize({
    readOnly: true, resolvePlugins() { assert.fail('should not resolve a read-only turn'); },
  }, {}, pluginIds);
  assert.match(restricted.reason, /普通对话/);
  const pin = { name: 'test-extension', version: '1.0.0', revision: 'old' };
  for (const id of ['pi', 'codex', 'claude-acp', 'dsh']) {
    const { grant, items } = await open(id, { pluginIds });
    try {
      assert.equal(items[0].pluginId, selected);
      await assert.rejects(adapter.manage('installAndStart', pin), { code: 'DSH_IN_USE' });
      const invoke = client(grant);
      const result = await invoke();
      assert.deepEqual(result.tools.map(item => item.name), ['extension.hello']);
      assert.equal(Object.hasOwn(result.tools[0], 'pluginName'), false);
      for (const name of ['table.read', 'extension.other', 'extension.unowned']) {
        assert.equal((await invoke(name)).denied, true);
      }
      assert.deepEqual(await invoke('extension.hello'), { value: 'hello' });
    } finally { grant.cleanup(); }
  }
  assert.deepEqual(observed, []);
  assert.deepEqual(approvals, Array(4).fill('hello'));
  live.identity = actor('another-account');
  await assert.rejects(open('pi', { pluginIds }));
  live.identity = identity;
  await assert.rejects(adapter.manage('installAndStart', pin), { code: 'DSH_INDEX_STALE' });
  const { grant } = await open('pi', { pluginIds });
  await adapter.manage('stop');
  assert.equal(fs.existsSync(leases.location(grant.configFile)), false);
  assert.equal(dsh.unavailableSelection(app, pluginIds), true);
  assert.equal((await catalog()).dshSelections, undefined);
  const restarted = await adapter.manage('start');
  assert.notEqual(restarted.selections[0].pluginId, selected);
  await assert.rejects(open('pi', { pluginIds }), /DSH 扩展.*重新选择/);
  login.abort();
  assert.deepEqual(adapter.selections(), []);
});

test('offline installed DSH packages work through the desktop grant, without an Agent or Hub',
  { skip: !process.env.SODUWORK_TEST_DSH_ROOT }, async t => {
    const { open } = setup(t, { locate: () => process.env.SODUWORK_TEST_DSH_ROOT, createProcess: undefined });
    for (const id of ['pi', 'codex', 'claude-acp', 'dsh']) {
      const { grant } = await open(id);
      try {
        const invoke = client(grant);
        assert.deepEqual(await invoke('table.read', { text: 'title,value\n"one,two",2' }),
          { rows: [['title', 'value'], ['one,two', '2']] });
        assert.equal((await invoke('skills.list'))[0].name, 'dsh-badge');
        assert.ok((await invoke('skills.get', { name: 'dsh-badge' })).content.length);
        assert.equal((await invoke('table.read', { path: 'private.csv' })).denied, true);
      } finally { grant.cleanup(); }
    }
  });

test('a profile bundle is discovered at runtime, confirmed per call across four adapters, and revoked at logout',
  { skip: !process.env.SODUWORK_TEST_DSH_ROOT, timeout: 75000 }, async t => {
    const login = new AbortController();
    const who = actor();
    const confirmations = [];
    let allow = true;
    const { app, open, desktop } = setup(t, {
      locate: () => process.env.SODUWORK_TEST_DSH_ROOT, createProcess: undefined,
      auth: {
        identity: () => ({ clientId: who.clientId, hub: who.hub }),
        requestAdmission(_app, device) {
          assert.equal(device.session, undefined);
          return { identity: who, signal: login.signal };
        },
      },
      confirm(action, details) { confirmations.push({ action, details }); return allow; },
    });
    const market = dsh.current(app);
    const { owner } = require('./desktop-plugins/dsh-market.cjs');
    const home = path.join(app.getPath('userData'), 'dsh-extensions', owner(who));
    const name = require('../e2e/dsh-bundle.cjs').writeBundle(home);
    const manage = (action, payload) => market.manage(action, payload);
    const service = desktop.context.get('soduWorkCapabilities');
    assert.equal((await manage('status')).running, false);
    const started = await manage('start');
    assert.equal(started.running, true);
    assert.deepEqual(started.tools, [{
      name: 'extension.fixture_hello', description: 'Greet the sample user', pluginName: name,
    }]);
    assert.deepEqual((await manage('status')).tools, started.tools);
    const detail = service.describe('dsh.extension.fixture_hello');
    assert.equal(detail.description, 'Greet the sample user');
    assert.equal(detail.inputSchema.properties.who.type, 'string');
    assert.deepEqual(confirmations[0].details.map(pkg => pkg.name), [name]);
    await assert.rejects(manage('remove', { name }), { code: 'DSH_RUNNING' });
    for (const adapter of ['pi', 'codex', 'claude-acp', 'dsh']) {
      const { grant } = await open(adapter);
      try {
        const invoke = client(grant);
        const list = await invoke();
        assert.match(grant.guide, /原生扩展/);
        assert.deepEqual(list.tools.filter(row => row.name.startsWith('extension.')).map(row => row.name),
          ['extension.fixture_hello']);
        assert.equal((await invoke('extension.read')).denied, true);
        allow = false;
        assert.equal((await invoke('extension.fixture_hello', { who: 'Ada' })).denied, true);
        allow = true;
        assert.deepEqual(await invoke('extension.fixture_hello', { who: 'Ada' }), { value: 'Hello Ada' });
        assert.deepEqual(confirmations.at(-1).details, {
          adapterId: adapter, pluginName: name, name: 'fixture_hello', args: '{"who":"Ada"}',
        });
      } finally { grant.cleanup(); }
    }
    assert.equal(confirmations.filter(item => item.action === 'invoke').length, 8);
    assert.deepEqual(started.selections.map(item => item.pluginName), [name]);
    const { grant } = await open('pi', { pluginIds: [started.selections[0].pluginId] });
    const invoke = client(grant);
    assert.deepEqual((await invoke()).tools.map(tool => tool.name), ['extension.fixture_hello']);
    assert.equal((await invoke('table.read', { text: 'a,b' })).denied, true);
    assert.deepEqual(await invoke('extension.fixture_hello', { who: 'Ada' }), { value: 'Hello Ada' });
    login.abort();
    assert.equal(fs.existsSync(leases.location(grant.configFile)), false);
    assert.equal(service.list({ source: 'dsh' }).some(row => row.id.includes('extension.')), false);
    grant.cleanup();
    await assert.rejects(manage('status'));
  });
