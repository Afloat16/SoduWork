'use strict';

// Opt in with SODUWORK_TEST_DSH_ROOT=/path/to/@deepseek-ai/dsh node e2e/dsh-community-tool.cjs
// Requires pnpm, the public catalog and npm. Uses a disposable desktop, no Hub or model.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createDesktopHost } = require('../main/desktop-host.cjs');
const { createPiSessionBridge } = require('../main/agent-runtime/pi-session-bridge');
const dsh = require('../main/desktop-plugins/dsh-plugins.cjs');
const marketApi = require('../main/desktop-plugins/dsh-market.cjs');
const { createChild } = require('../main/desktop-plugins/dsh-market-process.cjs');
const grants = require('../main/pi-session/plugin-grant');
const leases = require('../../skills/mcp-tools/scripts/lease-file.cjs');

const root = process.env.SODUWORK_TEST_DSH_ROOT;
const name = 'dsh-calc-tool', version = '0.1.0', tool = 'extension.calc';
// Pin the reviewed Cordis overlay, manifest and both executable files before activation.
// This release's only JS import is its local expression parser.
const reviewed = {
  'package.json': '427322effb559a208c014cdca6cccdfc1cdee911abe95f7b80a3edb33a7a86f4',
  'cordis.patch.yml': 'f90c06863d560e8be3d548c165e1273f04c1041fbd30bdf954b39b948a0d4d75',
  'index.js': 'e6478e91312e55d85240a2ecef22b8afcf92dac57f8dcc56d581fdd78780e24c',
  'lib/evaluate.js': '9d5a212cf6dece3446c7738ef07eba69e1839e0956be0ed912a7f42dcf02d816',
};

function checkInstall(home) {
  const dir = path.join(home, 'profiles/soduwork/node_modules', name);
  for (const [relative, hash] of Object.entries(reviewed)) {
    const file = path.join(dir, relative);
    assert.equal(path.relative(file, fs.realpathSync.native(file)), '');
    assert.equal(createHash('sha256').update(fs.readFileSync(file)).digest('hex'), hash, relative);
  }
}

async function call(grant, operation, args) {
  const server = leases.load(grant.configFile).servers[grants.SERVER_NAME];
  const response = await fetch(server.url, { method: 'POST', headers: server.headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: operation, arguments: { server: dsh.NAME, ...args } } }) });
  assert.equal(response.ok, true);
  return JSON.parse((await response.json()).result.content[0].text);
}

test('install and start a community calculator in one step, protect active turns and revoke old grants',
  { skip: !root, timeout: 360000 }, async t => {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-dsh-calc-')));
    const app = { getPath: () => dir };
    const desktop = createDesktopHost();
    const bridge = createPiSessionBridge({ context: desktop.context,
      sessionModule: { open: assert.fail, probe: assert.fail } });
    t.after(async () => {
      try { await desktop.close(() => bridge.dispose()); }
      finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
    });
    const iat = Math.floor(Date.now() / 1000) - 5;
    const claims = { typ: 'device', cid: 'sample-client', uid: 'sample', iat, exp: iat + 3600 };
    const identity = { hub: 'https://hub.invalid', clientId: claims.cid,
      session: Buffer.from(JSON.stringify(claims)).toString('base64url') + '.' + 'a'.repeat(64) };
    const login = new AbortController();
    const expression = '6 * (3 + 4)';
    const approvals = [];
    let installApprovals = 0, verifiedStarts = 0;
    // Keep the production catalog, pnpm and DSH workers. Guard every native spawn
    // after installation so an unexpected package never starts in this test.
    const { createMarket } = marketApi;
    t.mock.method(marketApi, 'createMarket', options => createMarket({
      ...options, spawn(child) {
        assert.equal(child.home, path.join(dir, 'dsh-extensions', marketApi.owner(identity)));
        if (child.native) {
          checkInstall(child.home);
          verifiedStarts++;
        }
        return createChild(child);
      },
    }));
    desktop.mount((_ctx, plugins) => {
      require('../main/desktop-plugins/capability-service.cjs').register(plugins);
      dsh.register(plugins, { app, locate: () => root, auth: {
        identity: () => ({ clientId: identity.clientId, hub: identity.hub }),
        requestAdmission: () => ({ identity, signal: login.signal }),
      }, confirm(action, data) {
        if (action === 'installAndStart') {
          assert.deepEqual(data.selected, [{ name, version }]);
          assert.equal(data.reload, false);
          installApprovals++;
          const { target } = data;
          return target.name === name && target.version === version &&
            target.spec === name + '@' + version && target.source.type === 'npm' &&
            (!target.registry || target.registry === 'https://registry.npmjs.org/');
        }
        if (action === 'start') {
          assert.equal(verifiedStarts, 1, 'initial activation must use the single install confirmation');
          assert.deepEqual(data, [{ name, version, enabled: true }]);
          return true;
        }
        if (action !== 'invoke' || data.pluginName !== name || data.name !== 'calc' ||
            data.args !== JSON.stringify({ expression })) return false;
        approvals.push(data.adapterId);
        return true;
      } });
    });
    const market = dsh.current(app);
    const service = desktop.context.get('soduWorkCapabilities');
    const { source, installed } = await market.manage('status');
    assert.deepEqual(installed, []);
    await market.manage('refresh', { source });
    const { revision, items } = await market.manage('search', { query: name });
    assert.ok(items.some(row => row.name === name));
    let offset = 0, found = false;
    do {
      const page = await market.manage('marketPage', { revision, offset, locale: 'zh-CN' });
      assert.ok(page.items.length <= 400);
      assert.ok(page.items.every(row => !row.source && !row.spec));
      found = page.items.some(row => row.name === name && row.version === version);
      assert.ok(page.next === null || page.next > offset);
      offset = page.next;
    } while (!found && offset !== null);
    assert.ok(found, 'the signed-off calculator version must be reachable from the market panel');
    const disabled = [{ name, version, enabled: false }];
    const install = () => market.manage('installAndStart', { name, version, revision });
    assert.equal(service.describe('dsh.' + tool), undefined);
    const started = await install();
    assert.equal(installApprovals, 1);
    assert.equal(verifiedStarts, 1);
    assert.equal(started.running, true);
    assert.deepEqual((await market.manage('status')).installed, [{ name, version, enabled: true }]);
    assert.deepEqual(started.selections.map(row => row.pluginName), [name]);
    const pluginIds = [started.selections[0].pluginId];
    assert.ok(service.describe('dsh.' + tool));
    const adapters = ['pi', 'codex', 'claude-acp', 'dsh'];
    const open = adapterId => grants.resolve({ app, ref: 'test', identityOf: () => identity, pluginIds,
      dshTurn: { identity, adapterId, isCurrent: () => true } });
    for (const adapterId of adapters) {
      const { grant } = await open(adapterId);
      try {
        await assert.rejects(install(), { code: 'DSH_IN_USE' });
        assert.deepEqual((await call(grant, 'plugin_mcp_list')).tools.map(item => item.name), [tool]);
        assert.deepEqual(await call(grant, 'plugin_mcp_call', { tool, arguments: { expression } }), { value: 42 });
        t.diagnostic(adapterId + ' returned 42');
      } finally { grant.cleanup(); }
    }
    await assert.rejects(install(), { code: 'DSH_ENABLED' });
    assert.equal(installApprovals, 1);
    assert.deepEqual(approvals, adapters);
    const { grant } = await open('pi');
    try {
      await market.manage('stop');
      assert.equal(fs.existsSync(leases.location(grant.configFile)), false);
      assert.equal(service.describe('dsh.' + tool), undefined);
      assert.deepEqual(market.selections(), []);
      await assert.rejects(open('pi'), /重新选择/);
    } finally { grant.cleanup(); }
    const restarted = await market.manage('start');
    assert.equal(verifiedStarts, 2);
    assert.deepEqual(restarted.selections.map(row => row.pluginName), [name]);
    assert.notEqual(restarted.selections[0].pluginId, pluginIds[0]);
    await assert.rejects(open('pi'), /重新选择/);
    await market.manage('stop');
    assert.deepEqual(await market.manage('enable', { name, enabled: false }), disabled);
    assert.deepEqual(await market.manage('remove', { name }), []);
    assert.deepEqual((await market.manage('status')).installed, []);
  });
