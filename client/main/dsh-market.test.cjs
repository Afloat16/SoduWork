'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { catalog } = require('./desktop-plugins/dsh-market-catalog.cjs');
const { createMarket, owner } = require('./desktop-plugins/dsh-market.cjs');

async function temporary(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sw-market-test-'));
  t.after(() => fs.rm(home, { recursive: true, force: true, maxRetries: 3 }));
  return home;
}

test('neither a tampered market UI cache nor a matching-size mirror response can supply browser code', async t => {
  const { clientScripts } = require('./desktop-plugins/dsh-market-client.cjs');
  const home = await fs.realpath(await temporary(t));
  const modules = path.join(home, 'node_modules', '@deepseek-ai');
  for (const name of ['react', 'primitives']) {
    const lib = path.join(modules, 'dsh-client-ui-' + name, 'lib');
    await fs.mkdir(lib, { recursive: true });
    const suffixes = name === 'react' ? ['.rolldown-runtime', '.react', '.react-dom', '.react-dom-client',
      '.react-jsx-runtime', '.react-virtual', ''] : [''];
    for (const suffix of suffixes) await fs.writeFile(path.join(lib, 'client' + suffix + '.js'), '/* fixture */');
  }
  const cache = path.join(home, 'dsh-extensions', 'ui');
  await fs.mkdir(cache, { recursive: true });
  const fake = Buffer.alloc(1672935, 32);
  await fs.writeFile(path.join(cache, 'dshmarket-1.89.1.js'), fake);
  const urls = [];
  await assert.rejects(clientScripts(home, home, new AbortController().signal, async url => {
    urls.push(url);
    return fake;
  }), /client unavailable/);
  assert.deepEqual(urls, ['https://cdn.jsdelivr.net/npm/dshmarket@1.89.1/client/client.js',
    'https://unpkg.com/dshmarket@1.89.1/client/client.js']);
});

test('the latest verified snapshot survives offline, rejects changed sources and invalid refreshes', async t => {
  const home = await temporary(t);
  const source = 'https://catalog.example/index.json';
  const signal = new AbortController().signal;
  let bytes = Buffer.from('{"title":"Testing"}');
  const open = () => catalog({ home, download: () => bytes, createIndex: async ({ data }) => ({
    search: () => ({ title: data.title, items: [] }), resolve: (name, version) => ({ name, version }),
  }) });
  const first = open();
  const a = await first.refresh({ source }, signal);
  assert.equal((await open().search()).title, 'Testing');
  const b = await first.refresh({ source: 'https://another.example/index.json' }, signal);
  assert.notEqual(a.revision, b.revision);
  await assert.rejects(first.marketPage({ revision: a.revision }), { code: 'DSH_INDEX_STALE' });
  await assert.rejects(first.resolve({ revision: a.revision }), { code: 'DSH_INDEX_STALE' });
  bytes = Buffer.from('{"corrupt"');
  await assert.rejects(first.refresh({ source }, signal));
  assert.equal((await open().header()).revision, b.revision);
  assert.deepEqual(await open().resolve({ ...b, name: 'example', version: '1.0.1' }), { name: 'example', version: '1.0.1' });
  await fs.appendFile(path.join(home, 'market.snapshot'), ' ');
  await assert.rejects(open().search(), { code: 'DSH_INDEX_STALE' });
});

test('the workspace can only install the pinned index target, denying concurrent changes and late approvals', async t => {
  const home = await temporary(t);
  let identity = { session: 'fake-session', clientId: 'dev', hub: 'https://test.invalid' };
  const target = { name: 'fixture', version: '1.0.1', spec: 'fixture@1.0.1', source: { type: 'npm' } };
  const payload = { name: 'fixture', version: '1.0.1', revision: 'first', spec: 'injected' };
  const writes = [];
  let choice = false;
  const adapter = createMarket({
    app: { getPath: () => home }, account: owner(identity), identityOf: () => identity,
    spawn: async () => ({
      async call(action, options) {
        if (action === 'resolve') {
          assert.deepEqual(options, { name: payload.name, version: payload.version, revision: payload.revision });
          return target;
        }
        assert.equal(action, 'install');
        writes.push(options);
      },
      close() {},
    }),
    async confirm(action, data) {
      assert.equal(action, 'install');
      assert.deepEqual(data, target);
      await assert.rejects(adapter.request('refresh', {}), { code: 'DSH_BUSY' });
      if (choice === 'logout') identity = null;
      return !!choice;
    },
  });
  t.after(() => adapter.dispose());
  await assert.rejects(adapter.request('install', payload), { code: 'DSH_CANCELLED' });
  choice = true;
  await adapter.request('install', payload);
  choice = 'logout';
  await assert.rejects(adapter.request('install', payload), { code: 'DSH_ACCOUNT_CHANGED' });
  assert.deepEqual(writes, [target]);
});

async function activationFixture(t) {
  const home = await temporary(t);
  const adapter = { capabilities: [{ id: 'mcp' }] };
  const { service } = require('./desktop-plugins/capability-service.cjs').createCapabilityService({
    describe() { return adapter; },
  });
  const pin = { name: 'beta', version: '1.2.3', revision: 'verified' };
  const target = { name: pin.name, version: pin.version, spec: 'beta@1.2.3', source: { type: 'npm' } };
  const state = {
    identity: { session: 'fixture', clientId: 'dev', hub: 'https://test.invalid' },
    installed: [{ name: 'alpha', version: '1.0.0', enabled: true }, { name: 'other', version: '2.0.0', enabled: false }],
    confirmations: [], starts: [], writes: [], closed: 0,
  };
  const market = createMarket({
    app: { getPath: () => home }, account: owner(state.identity), identityOf: () => state.identity, service,
    async confirm(action, data) {
      state.confirmations.push({ action, data });
      return state.confirm ? state.confirm(action) : true;
    },
    spawn: async ({ native }) => native ? {
      async call(action, options) {
        if (action === 'invoke') return { value: 'done' };
        assert.equal(action, 'start');
        state.starts.push(options.expected);
        return options.expected.map(({ name, version }) => ({
          name, pluginName: name, pluginVersion: version, description: '', inputSchema: { type: 'object' },
        }));
      },
      close() { state.closed++; },
    } : {
      async call(action, options) {
        if (action === 'status') return { installed: structuredClone(state.installed) };
        if (action === 'resolve') { assert.deepEqual(options, pin); return target; }
        state.writes.push({ action, options });
        if (action === 'install') {
          assert.deepEqual(options, target);
          state.installed.push({ name: pin.name, version: pin.version, enabled: false });
        } else {
          assert.equal(action, 'enable');
          state.installed.find(row => row.name === options.name).enabled = options.enabled;
          state.onEnable?.(options.enabled);
        }
        return structuredClone(state.installed);
      },
      close() {},
    },
  });
  t.after(() => market.dispose());
  const run = () => market.request('installAndStart', pin);
  return { market, service, state, target, run };
}

test('installation and activation approve one pinned set without granting any tool calls', async t => {
  const { market, service, state, target, run } = await activationFixture(t);
  const selected = [{ name: 'alpha', version: '1.0.0' }, { name: 'beta', version: '1.2.3' }];
  const result = await run();
  assert.deepEqual(state.confirmations, [{ action: 'installAndStart', data: { target, selected, reload: false } }]);
  assert.deepEqual(state.starts, [selected]);
  assert.equal(result.running, true);
  assert.deepEqual(result.tools.map(tool => tool.pluginName), ['alpha', 'beta']);
  assert.deepEqual(state.writes, [{ action: 'install', options: target },
    { action: 'enable', options: { name: 'beta', enabled: true } }]);
  await assert.rejects(run(), { code: 'DSH_ENABLED' });
  await assert.rejects(market.request('install', target), { code: 'DSH_RUNNING' });
  state.confirm = () => false;
  await assert.rejects(service.invoke('dsh.extension.beta', {}, { source: 'dsh', adapterId: 'pi',
    extensionOwner: market.account, authorize: () => true }), { code: 'DSH_CANCELLED' });
  assert.equal(state.confirmations.at(-1).action, 'invoke');
});

test('reload protects active turns, calls and leases taken during confirmation, then revokes stale grants', async t => {
  const { market, state, service, run } = await activationFixture(t);
  await market.request('start');
  const old = market.grant(state.identity);
  const release = old.acquire(), second = old.acquire();
  release();
  release();
  await assert.rejects(run(), { code: 'DSH_IN_USE' });
  second();
  state.confirm = async action => {
    assert.equal(action, 'invoke');
    await assert.rejects(run(), { code: 'DSH_IN_USE' });
    return true;
  };
  await service.invoke('dsh.extension.alpha', {}, { source: 'dsh', adapterId: 'pi',
    extensionOwner: market.account, authorize: () => true });
  let lateRelease;
  state.confirm = () => { lateRelease = old.acquire(); return true; };
  await assert.rejects(run(), { code: 'DSH_IN_USE' });
  lateRelease();
  state.confirm = () => false;
  await assert.rejects(run(), { code: 'DSH_CANCELLED' });
  assert.equal(old.signal.aborted, false);
  assert.deepEqual(state.writes, []);
  state.confirm = () => true;
  await run();
  assert.equal(state.confirmations.at(-1).data.reload, true);
  assert.equal(state.closed, 1);
  assert.equal(old.signal.aborted, true);
  assert.throws(old.acquire, { code: 'DSH_STOPPED' });
  assert.equal(market.grant(state.identity).tools.length, 2);
});

test('changing versions after approval or introducing an unapproved bundle prevents boot', async t => {
  const { state, run } = await activationFixture(t);
  state.confirm = () => { state.installed[0].version = '1.1.0'; return true; };
  await assert.rejects(run(), { code: 'DSH_PROFILE_CHANGED' });
  assert.deepEqual(state.writes, []);
  state.confirm = () => true;
  state.onEnable = enabled => { if (enabled) state.installed[1].enabled = true; };
  await assert.rejects(run(), { code: 'DSH_PROFILE_CHANGED' });
  assert.deepEqual(state.starts, []);
  assert.deepEqual(state.installed.map(row => row.enabled), [true, true, false]);
});

test('a failed publication cleans up partial tools and disables only the new extension', async t => {
  const { market, state, service, run } = await activationFixture(t);
  await market.request('start');
  const conflict = { id: 'dsh.extension.beta', permission: 'read', source: 'fixture' };
  service.register(conflict, () => {});
  await assert.rejects(run(), { code: 'DSH_ACTIVATION_FAILED', restartRequired: true });
  assert.deepEqual(state.installed.map(row => row.enabled), [true, false, false]);
  assert.equal(market.grant(state.identity), null);
  assert.equal(state.closed, 2);
  assert.deepEqual(service.list().map(row => row.source), ['fixture']);
});

test('a replacement version is never disabled by old activation cleanup', async t => {
  const { market, state, run } = await activationFixture(t);
  await assert.rejects(market.request('installAndStart', { name: 'beta', version: '1.2.3' }),
    { code: 'DSH_INVALID_REQUEST' });
  state.onEnable = () => { state.installed.at(-1).version = '2.0.0'; };
  await assert.rejects(run(), { code: 'DSH_RESTORE_FAILED' });
  assert.deepEqual(state.writes.map(item => item.action), ['install', 'enable']);
  assert.deepEqual(state.starts, []);
});

test('account changes abort activation without sending more profile commands', async t => {
  const { state, run } = await activationFixture(t);
  state.onEnable = () => { state.identity = null; };
  await assert.rejects(run(), { code: 'DSH_ACCOUNT_CHANGED' });
  assert.deepEqual(state.writes.map(item => item.action), ['install', 'enable']);
  assert.deepEqual(state.starts, []);
});

test('tool ownership requires an exact approved bundle and version; old unscoped tools keep working', async t => {
  const root = await temporary(t);
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.0.0' }));
  const identity = { session: 'fixture', clientId: 'dev', hub: 'https://test.invalid' };
  const { service } = require('./desktop-plugins/capability-service.cjs').createCapabilityService();
  const installed = ['@fixture/one', 'two'].map((name, index) => ({ name, version: '1.0.0', enabled: index === 0 }));
  const items = [
    { name: 'other_prefix', pluginName: '@fixture/one', pluginVersion: '1.0.0' },
    { name: 'one_wrong_version', pluginName: '@fixture/one', pluginVersion: '2.0.0' },
    { name: 'one_disabled', pluginName: 'two', pluginVersion: '1.0.0' },
    { name: 'one_unverified', pluginName: '@fixture/one' },
    { name: 'one_old' },
  ].map(item => ({ ...item, description: '', inputSchema: { type: 'object' } }));
  // Valid JSON Schema can contain field names the desktop metadata store forbids.
  items[1].inputSchema.properties = { constructor: { type: 'string' } };
  const market = createMarket({
    root, app: { getPath: () => root }, account: owner(identity), identityOf: () => identity,
    confirm: async () => true,
    spawn: async () => ({
      async call(action) { return action === 'status' ? { installed } : items; },
      async close() {},
    }),
    service,
  });
  t.after(() => market.dispose());
  const { tools } = await market.request('start');
  const expected = items.map(({ name }, index) => ({
    name: 'extension.' + name, description: '', ...(index ? {} : { pluginName: '@fixture/one' }),
  }));
  assert.deepEqual(tools, expected);
  assert.deepEqual((await market.request('status')).tools, expected);
  assert.deepEqual(market.grant(identity).tools.map(({ inputSchema, ...tool }) => tool), expected);
  assert.equal(service.describe('dsh.extension.one_old').inputSchema.type, 'object');
  assert.equal(service.describe('dsh.extension.one_wrong_version').inputSchema, undefined);
  await market.request('stop');
  assert.equal(service.describe('dsh.extension.other_prefix'), undefined);
  assert.equal(market.grant(identity), null);
});

test('native IPC binds main frame and workspace; no raw installation target or plugin path is accepted', async () => {
  let handler;
  const mainFrame = { url: pathToFileURL(path.resolve(__dirname, '../desk.html')).href + '?panel=workspace' };
  const sender = { mainFrame };
  const workspace = { webContents: sender };
  const api = require('./desktop-plugins/dsh-market-ipc.cjs');
  const prompts = [];
  const confirm = api.install({ app: {}, ipcMain: { handle: (_, fn) => { handler = fn; } }, workspace: () => workspace,
    dialog: { showMessageBox: async (_window, data) => { prompts.push(data); return { response: 0 }; } } });
  const denied = await handler({ sender, senderFrame: { ...mainFrame } }, 'status');
  assert.equal(denied.ok, false);
  assert.deepEqual(await handler({ sender, senderFrame: mainFrame }, 'install', { spec: 'file:abc' }), denied);
  assert.deepEqual(await handler({ sender, senderFrame: mainFrame }, 'installAndStart', { enabled: true }), denied);
  assert.deepEqual(await handler({ sender, senderFrame: mainFrame }, 'marketClient', { source: 'file:abc' }), denied);
  assert.notDeepEqual(await handler({ sender, senderFrame: mainFrame }, 'marketClient'), denied);
  assert.deepEqual(await handler({ sender, senderFrame: mainFrame }, 'invoke', { args: '{}' }), denied);
  assert.deepEqual(await handler({ sender: { mainFrame }, senderFrame: mainFrame }, 'status'), denied);
  assert.notDeepEqual(await handler({ sender, senderFrame: mainFrame }, 'status'), denied);
  assert.equal(await confirm('invoke', { adapterId: 'pi', name: 'demo', args: '{"v":"\u202e"}' }), false);
  assert.match(prompts[0].detail, /\\u202e/);
  assert.equal(prompts[0].cancelId, prompts[0].defaultId);
  await confirm('invoke', { adapterId: 'pi', pluginName: '@sample/notes', name: 'list', args: '{}' });
  assert.equal(prompts[1].detail, 'pi  /  @sample/notes  /  list\n\n{}');
  const target = { name: 'beta', version: '1.2.3', source: { type: 'npm', registry: 'https://example.invalid/' } };
  await confirm('installAndStart', { target, selected: [{ name: 'alpha', version: '1.0.0' }, target], reload: true });
  assert.equal(prompts.length, 3);
  assert.match(prompts[2].detail, /beta@1\.2\.3\nhttps:\/\/example\.invalid\//);
  assert.match(prompts[2].detail, /alpha@1\.0\.0\nbeta@1\.2\.3/);
  assert.equal(prompts[2].defaultId, prompts[2].cancelId);
  assert.equal(prompts[2].type, 'warning');
});
