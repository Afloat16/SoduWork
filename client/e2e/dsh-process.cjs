'use strict';
// node e2e/dsh-process.cjs <installed @deepseek-ai/dsh directory> [--electron]
// The optional Electron run exercises a minimal app.asar with a fresh profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { writeBundle } = require('./dsh-bundle.cjs');

async function exerciseBundle(main, root) {
  const { createChild } = require(path.join(main, 'desktop-plugins', 'dsh-market-process.cjs'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-bundle-smoke-'));
  const name = writeBundle(home);
  const spawn = native => createChild({ root, home, native, onExit() {} });
  let manager, runtime;
  try {
    manager = await spawn();
    const state = await manager.call('status');
    assert.deepEqual(state.installed, [{ name, version: '1.0.0', enabled: true }]);
    if (process.env.SODUWORK_TEST_DSH_INDEX) {
      const source = process.env.SODUWORK_TEST_DSH_INDEX;
      const page = await manager.call('refresh', { source, limit: 2 });
      assert.ok(page.total && page.items.length <= 2);
      console.log('Public DSH index verified: %d listings', page.total);
    }
    runtime = await spawn(true);
    await assert.rejects(runtime.call('start', { expected: [{ name, version: '9.9.9' }] }),
      { code: 'DSH_PROFILE_CHANGED' });
    const tools = await runtime.call('start', { expected: [{ name, version: '1.0.0' }] });
    assert.deepEqual(tools.map(tool => tool.name), ['fixture_hello']);
    assert.deepEqual(await runtime.call('invoke', { name: 'fixture_hello', args: { who: 'Ada' } }),
      { value: 'Hello Ada' });
    await assert.rejects(runtime.call('invoke', { name: 'read', args: {} }));
    await assert.rejects(runtime.call('status'));
    await runtime.close();
    const disabled = await manager.call('enable', { name, enabled: false });
    assert.equal(disabled[0].enabled, false);
  } finally {
    await Promise.all([manager?.close(), runtime?.close()]);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function exercise(main, root) {
  await exerciseBundle(main, root);
  const { createDshProcess } = require(path.join(main, 'desktop-plugins', 'dsh-process.cjs'));
  const worker = createDshProcess({ root });
  try {
    const [list, badge, table] = await Promise.all([
      worker.call('skills.list'), worker.call('skills.get', { name: 'dsh-badge' }),
      worker.call('table.read', { text: 'key,value\r\n"春,夏",32' }),
    ]);
    assert.deepEqual(list.map(skill => skill.name), ['dsh-badge']);
    assert.deepEqual(Object.keys(badge).sort(), ['content', 'description', 'invocation', 'name']);
    assert.ok(badge.content.length > 0);
    assert.deepEqual(table.rows, [['key', 'value'], ['春,夏', '32']]);
  } finally { await worker.dispose(); }
  console.log('DSH bundle, skills and CSV passed on Node %s (Electron %s)', process.versions.node,
    process.versions.electron || 'off');
}

async function run() {
  assert.ok(process.argv[2], 'Supply the trusted local DSH package directory');
  const root = fs.realpathSync(process.argv[2]);
  const main = path.resolve(__dirname, '..', 'main');
  await exercise(main, root);
  if (!process.argv.includes('--electron')) return;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-dsh-smoke-'));
  try {
    const source = path.join(temp, 'source');
    for (const file of ['desktop-plugins/dsh-process.cjs', 'desktop-plugins/dsh-worker.cjs',
      'desktop-plugins/dsh-table.cjs', 'agent-runtime/process-rpc.js', 'package-media-request.cjs',
      ...['worker', 'index', 'source', 'runtime', 'catalog', 'process', 'profile']
        .map(name => 'desktop-plugins/dsh-market-' + name + '.cjs')]) {
      fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
      fs.copyFileSync(path.join(main, file), path.join(source, file));
    }
    const archive = path.join(temp, 'app.asar');
    await require('@electron/asar').createPackageWithOptions(source, archive, {
      unpack: '**/{dsh-market-worker.cjs,dsh-market-runtime.cjs,process-rpc.js}',
    });
    const env = { ...process.env, SODUWORK_TEST_DSH_ASAR: archive, SODUWORK_TEST_DSH_ROOT: root };
    for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_NO_ATTACH_CONSOLE',
      'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
    const child = spawnSync(require('electron'), [__filename, '--user-data-dir=' + path.join(temp, 'profile'),
      '--disable-background-networking', '--disable-gpu'], { env, windowsHide: true, timeout: 30000, stdio: 'inherit' });
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
  } finally { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); }
}

if (process.versions.electron) {
  const { app } = require('electron');
  app.whenReady().then(() => exercise(process.env.SODUWORK_TEST_DSH_ASAR, process.env.SODUWORK_TEST_DSH_ROOT))
    .then(() => app.exit(0), error => { console.error(error); app.exit(1); });
} else run().catch(error => { console.error(error); process.exitCode = 1; });
