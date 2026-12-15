'use strict';
// Follow installer-update.cjs after all compatibility checks that reuse it.
// Operates only on that run's generated product/GUID and temporary directories.
const fs = require('node:fs/promises'), sync = require('node:fs');
const path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { validateFixtureGuid } = require('./fixtures/isolated-installer-build.cjs');
const { installerSpawnOptions } = require('./fixtures/installer-spawn-options.cjs');
async function run(file, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, ...installerSpawnOptions(file, args), env, stdio: 'ignore' });
    child.once('error', reject); child.once('exit', resolve);
  });
}
async function prepareTransaction() {
  const { prepareFixture } = require('../scripts/installer-compatibility-gate.cjs');
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-uninstall-e2e-'));
  const fixture = path.join(work, 'project');
  await prepareFixture(fixture);
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^SODUWORK_E2E_|^ELECTRON_RUN_AS_NODE$/i.test(name)) delete env[name];
  const result = spawnSync(process.execPath, [path.join(fixture, 'e2e/installer-update.cjs'), work],
    { cwd: fixture, env, stdio: 'inherit', windowsHide: true, timeout: 600000 });
  assert.equal(result.status, 0, result.error?.message || 'Isolated Windows installation failed');
  return path.join(work, 'report.json');
}
async function main() {
  assert.equal(process.platform, 'win32');
  const input = process.argv[2] === '--standalone' ? await prepareTransaction() : path.resolve(process.argv[2]);
  const data = JSON.parse(await fs.readFile(input, 'utf8'));
  const { root, installed, fresh, setup, guid, productName, executableName, mode, id } = data;
  assert.equal(path.dirname(root), os.tmpdir());
  assert.match(path.basename(root), /^soduwork-update-e2e-/);
  validateFixtureGuid(guid);
  const expectedName = 'SoduWorkE2E_' + guid.replaceAll('-', '').toLowerCase();
  assert.equal(productName, expectedName); assert.equal(executableName, expectedName);
  assert.match(id, /^com\.soduwork\.update\.e2e\./);
  assert.ok(['currentuser', 'allusers'].includes(mode));
  for (const dir of [installed, fresh]) assert.equal(path.dirname(path.resolve(dir)), root);
  assert.equal(path.dirname(setup), path.join(root, 'dist'));
  const config = JSON.parse(await fs.readFile(path.join(root, 'dist-builder.json'), 'utf8'));
  assert.equal(config.nsis.guid, guid); assert.equal(config.appId, id);
  assert.equal(config.productName, productName); assert.equal(config.win.executableName, executableName);
  const checks = [];
  const trace = path.join(root, 'uninstall-trace.txt');
  const hive = mode === 'allusers' ? 'HKLM' : 'HKCU';
  const wrapper = await fs.readFile(config.nsis.include, 'utf8');
  const uninstallName = 'Uninstall ' + executableName + '.exe';
  async function idle() {
    const deadline = Date.now() + 120000;
    while (true) {
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `@(Get-CimInstance Win32_Process -Filter "Name='${executableName}.exe'").Count`],
        { windowsHide: true, encoding: 'utf8', timeout: 10000 });
      assert.equal(result.status, 0, result.stderr || String(result.error));
      if (Number(result.stdout.trim()) === 0) return;
      assert.ok(Date.now() < deadline, 'Isolated fixture/maintenance process did not naturally exit');
      await new Promise(done => setTimeout(done, 250));
    }
  }
  async function uninstall(dir, name, expected = 0) {
    assert.equal(path.dirname(dir), root);
    await idle();
    const uninstaller = path.join(dir, uninstallName);
    await fs.access(uninstaller);
    const env = { ...process.env, NODE_OPTIONS: '--require=Z:\\missing-uninstall-injection.cjs', NODE_PATH: 'Z:\\missing-node-path',
      SODUWORK_UNINSTALL_ID: '{00000000-0000-0000-0000-000000000000}' };
    delete env.ELECTRON_RUN_AS_NODE;
    await fs.rm(trace, { force: true });
    const code = await run(uninstaller, ['/S', '/' + mode, '_?=' + dir], env);
    if (code !== expected) {
      const details = await fs.readFile(trace, 'utf16le').catch(() => 'No native trace recorded');
      console.error('Isolated uninstall failed in %s: %s', path.basename(dir), details.trim());
    }
    assert.equal(code, expected, name);
    if (expected !== 0) {
      await fs.access(uninstaller);
      await fs.access(path.join(dir, executableName + '.exe'));
      await fs.access(path.join(dir, '.soduwork-install-id'));
      checks.push({ name, directory: dir, code });
      return;
    }
    for (const name of [executableName + '.exe', 'resources', '.soduwork-versions', '.soduwork-retired']) {
      assert.equal(sync.existsSync(path.join(dir, name)), false, 'Uninstall left payload: ' + name);
    }
    checks.push({ name, directory: dir, code });
  }
  // The two installs share one product registration but have distinct IDs.
  // Starting the old uninstaller must never remove the currently registered one.
  const marker = path.join(installed, '.soduwork-launcher');
  const installedId = await fs.readFile(path.join(installed, '.soduwork-install-id'), 'utf8');
  assert.notEqual(await fs.readFile(path.join(fresh, '.soduwork-install-id'), 'utf8'), installedId);
  await uninstall(fresh, 'a stale in-place uninstaller refuses another installation', 2);
  assert.match(await fs.readFile(trace, 'utf16le'), /SW-REG/);
  await fs.unlink(marker);
  await fs.rm(trace, { force: true });
  // Without _?= NSIS starts a temporary copy. Its parent can exit with 0
  // before the copy makes a decision, so wait for the actual result.
  await run(path.join(fresh, uninstallName), ['/S', '/' + mode]);
  const deadline = Date.now() + 30000;
  while (true) {
    const result = await fs.readFile(trace, 'utf16le').catch(() => '');
    assert.doesNotMatch(result, /helper exit=/);
    if (result.includes('SW-REG')) break;
    assert.ok(Date.now() < deadline, 'Missing rejection from the temporary NSIS copy: ' + result);
    await new Promise(done => setTimeout(done, 100));
  }
  for (const dir of [fresh, installed]) {
    const token = await fs.readFile(path.join(dir, '.soduwork-active'), 'utf8');
    assert.match(token, /^ns[a-z0-9]+\.tmp$/i);
    await fs.access(path.join(dir, '.soduwork-versions', token, 'resources/app.asar'));
    await fs.access(path.join(dir, executableName + '.exe'));
  }
  assert.equal(await fs.readFile(path.join(installed, '.soduwork-install-id'), 'utf8'), installedId);
  await fs.writeFile(marker, '1');
  checks.push({ name: 'a stale self-copy cannot recover and remove a different installation', directory: fresh });
  for (const dir of [installed, fresh]) {
    // The update test leaves two historical paths sharing one fixture identity.
    // Restore its second path with a real reinstall so the upstream uninstaller
    // resolves that location from its own registration, not a fabricated key.
    if (dir === fresh) assert.equal(await run(setup, ['/S', '/' + mode, '/D=' + dir]), 0);
    await uninstall(dir, 'native uninstall removes deep Unicode resources with contaminated host Node environment');
  }
  const recovery = path.join(root, 'ownership-recovery');
  assert.equal(await run(setup, ['/S', '/' + mode, '/D=' + recovery]), 0);
  await idle();
  const identity = path.join(recovery, '.soduwork-install-id');
  const original = await fs.readFile(identity);
  const token = await fs.readFile(path.join(recovery, '.soduwork-active'), 'utf8');
  assert.match(token, /^ns[a-z0-9]+\.tmp$/i);
  const payload = path.join(recovery, '.soduwork-versions', token);
  await fs.unlink(path.join(recovery, '.soduwork-launcher'));
  await fs.writeFile(identity, '{00000000-0000-0000-0000-000000000000}\nfresh');
  await uninstall(recovery, 'a conflicting identity refuses deletion despite an inherited environment value', 2);
  await fs.access(path.join(payload, 'resources/app.asar'));
  await fs.writeFile(identity, original);
  await fs.appendFile(identity, '\n' + 'x'.repeat(100));
  await uninstall(recovery, 'a damaged identity cannot authorize recovery', 2);
  assert.equal(await run(setup, ['/S', '/' + mode, '/D=' + recovery]), 0);
  assert.deepEqual(await fs.readFile(identity), original, 'repair must retain the original GUID and origin');
  assert.match(await fs.readFile(path.join(recovery, '.soduwork-update.log'), 'utf8'), /install-id-repaired/);
  await fs.unlink(path.join(recovery, '.soduwork-launcher'));
  await uninstall(recovery, 'the registered identity recovers a missing launcher marker');

  const damaged = path.join(root, 'missing-electron');
  assert.equal(await run(setup, ['/S', '/' + mode, '/D=' + damaged]), 0);
  await idle();
  const current = await fs.readFile(path.join(damaged, '.soduwork-active'), 'utf8');
  assert.match(current, /^ns[a-z0-9]+\.tmp$/i);
  const broken = path.join(damaged, '.soduwork-versions', current);
  await fs.unlink(path.join(broken, executableName + '.exe'));
  await fs.unlink(path.join(broken, 'resources/node/node.exe'));
  await uninstall(damaged, 'the embedded runtime works without installed Electron or Node');

  const aborted = path.join(root, 'aborted-first-install');
  await fs.mkdir(path.join(aborted, '.soduwork-active.next'), { recursive: true });
  const abortedCode = await run(setup, ['/S', '/' + mode, '/D=' + aborted]);
  assert.equal(abortedCode, 2);
  assert.match(await fs.readFile(path.join(aborted, '.soduwork-update.log'), 'utf8'), /pointer-write-failed/);
  for (const file of ['Uninstall ' + executableName + '.exe', '.soduwork-install-id', '.soduwork-launcher', executableName + '.exe']) {
    await assert.rejects(fs.access(path.join(aborted, file)), { code: 'ENOENT' });
  }
  checks.push({ name: 'failed first activation leaves no orphan uninstaller', directory: aborted, code: abortedCode });

  const failedMigration = path.join(root, 'failed-flat-migration');
  assert.equal(await run(setup, ['/S', '/' + mode, '/D=' + failedMigration]), 0);
  await idle();
  // Model the previous flat layout under the same already-registered identity.
  // The subsequent real update must publish the new uninstaller, then fail
  // its active-pointer commit, preserving the original recovery Electron.
  await fs.cp(path.join(root, 'dist/win-unpacked'), failedMigration, { recursive: true, force: true });
  for (const marker of ['.soduwork-active', '.soduwork-launcher']) await fs.rm(path.join(failedMigration, marker));
  await fs.mkdir(path.join(failedMigration, '.soduwork-active.next'));
  assert.notEqual(await run(setup, ['/S', '/' + mode, '--updated', '/D=' + failedMigration]), 0);
  assert.equal(sync.existsSync(path.join(failedMigration, '.soduwork-active')), false);
  await fs.access(path.join(failedMigration, 'SoduWork.previous.exe'));
  assert.match(await fs.readFile(path.join(failedMigration, '.soduwork-update.log'), 'utf8'), /pointer-write-failed/);
  await uninstall(failedMigration, 'failed flat-layout migration uninstalls with its preserved original Electron');

  // Simulate a migration that never committed a new GUID. Only seed keys
  // in the test namespace and refuse to change any existing registration.
  const previous = wrapper.match(/^!define SODUWORK_PREVIOUS_INSTALL_GUID "(SoduWork\.E2E\.Previous\.[a-f0-9]{16})"$/m)?.[1];
  assert.ok(previous, 'Missing isolated previous registration');
  const legacyKeys = ['Software\\' + previous, 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + previous];
  const legacy = path.join(root, '旧版本 custom location');
  await fs.cp(path.join(root, 'dist/win-unpacked'), legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, uninstallName), 'previous uninstaller');
  await fs.mkdir(path.join(legacy, '.soduwork-active.next'));
  function legacyReg(action, key, ...args) {
    assert.ok(legacyKeys.includes(key));
    const result = spawnSync('reg.exe', [action, hive + '\\' + key, ...args, '/reg:64'],
      { windowsHide: true, encoding: 'utf8' });
    if (result.error) throw result.error;
    return result.status;
  }
  for (const key of legacyKeys) assert.equal(legacyReg('query', key), 1);
  try {
    for (const [key, name, value] of [
      [legacyKeys[0], 'InstallLocation', legacy],
      [legacyKeys[1], 'DisplayName', 'SoduWork 1.12.86'],
      [legacyKeys[1], 'DisplayVersion', '1.12.86'],
      [legacyKeys[1], 'UninstallString', '"' + path.join(legacy, uninstallName) + '" /' + mode],
    ]) assert.equal(legacyReg('add', key, '/v', name, '/d', value, '/f'), 0);
    assert.equal(await run(setup, ['/S', '/' + mode, '--updated', '/D=' + legacy]), 2);
    assert.match(await fs.readFile(path.join(legacy, '.soduwork-update.log'), 'utf8'), /pointer-write-failed/);
    await uninstall(legacy, 'only the previous registration identifies the custom migration directory');
    for (const key of legacyKeys) assert.equal(legacyReg('query', key), 1);
  } finally {
    for (const key of legacyKeys) if (legacyReg('query', key) === 0) legacyReg('delete', key, '/f');
  }

  const historical = path.join(root, 'historical-active-name');
  assert.equal(await run(setup, ['/S', '/' + mode, '/D=' + historical]), 0);
  await idle();
  const active = await fs.readFile(path.join(historical, '.soduwork-active'), 'utf8');
  assert.match(active, /^ns[a-z0-9]+\.tmp$/i);
  await fs.rename(path.join(historical, '.soduwork-versions', active, executableName + '.exe'),
    path.join(historical, '.soduwork-versions', active, 'SoduWork.exe'));
  await uninstall(historical, 'historical active executable name remains uninstallable');
  assert.equal(await fs.readFile(path.join(root, 'profile/sentinel.txt'), 'utf8'), 'keep user data');
  const registryKeys = ['Software\\' + guid, 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + guid];
  registryKeys.push(...[...wrapper.matchAll(/!define SODUWORK_(?:FILE_VERB|OPEN_APP|PROTOCOL_KEY) "([^"]+)"/g)].map(match => match[1]));
  assert.equal(registryKeys.length, 5);
  for (const key of registryKeys) for (const view of ['32', '64']) {
    const query = spawnSync('reg.exe', ['query', hive + '\\' + key, '/reg:' + view], { windowsHide: true, encoding: 'utf8' });
    assert.equal(query.status, 1, 'Fixture registry entry remains: ' + key);
  }
  const result = { ok: true, kind: 'isolated-native-uninstall', root, guid, productName, executableName, checks,
    profilePreserved: true, registryKeysRemoved: registryKeys, finishedAt: new Date().toISOString() };
  const output = path.join(path.dirname(input), 'uninstall-report.json');
  await fs.writeFile(output, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ ...result, output }, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
