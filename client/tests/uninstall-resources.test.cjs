'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
const { cleanResources } = require('../build/uninstall-resources.cjs');
// A short temporary root on an 8.3-enabled Windows volume lets filesystem
// filters create the deliberately deep fixture before testing the remover.
const temporaryRoot = path.resolve(process.env.SODUWORK_UNINSTALL_TEST_TMP || os.tmpdir());
const installation = { executableName: 'fixture.exe', uninstallerName: 'Uninstall fixture.exe', mode: 'CurrentUser' };
const registeredId = '{ce8a305b-dbe6-4bf7-9851-c16d0a4541ca}';
async function bindIdentity(root) {
  await fs.writeFile(path.join(root, '.soduwork-install-id'), registeredId + '\nfresh');
  await fs.writeFile(path.join(root, '.soduwork-install-mode'), installation.mode);
  return { ...installation, registeredId };
}
async function fixture(t) {
  const parent = await fs.mkdtemp(path.join(temporaryRoot, 'soduwork-uninstall-test-'));
  const root = path.join(parent, 'installed'), payload = path.join(root, '.soduwork-versions/nsABC.tmp');
  const executable = path.join(payload, 'fixture.exe');
  await fs.mkdir(payload, { recursive: true });
  for (const [file, data] of [['.soduwork-launcher', '1'], ['.soduwork-active', 'nsABC.tmp']]) await fs.writeFile(path.join(root, file), data);
  await fs.writeFile(path.join(root, installation.executableName), 'launcher');
  await fs.writeFile(path.join(root, installation.uninstallerName), 'uninstaller');
  await fs.writeFile(path.join(payload, '.soduwork-release'), '1'); await fs.writeFile(executable, 'fixture');
  const outside = path.join(parent, 'profile'); await fs.mkdir(outside); await fs.writeFile(path.join(outside, 'sentinel'), 'keep');
  const resource = path.join(payload, 'resources', ...Array(13).fill('中文runtimeabcdefghijklmnop'), 'module.py');
  await fs.mkdir(path.dirname(resource), { recursive: true }); await fs.writeFile(resource, 'fixture');
  t.after(async () => {
    assert.equal(path.dirname(parent), temporaryRoot); assert.ok(path.basename(parent).startsWith('soduwork-uninstall-test-'));
    await fs.rm(parent, { recursive: true, force: true });
  });
  return { parent, root, payload, executable, outside, resource };
}
test('removes deep Unicode runtime resources while retaining executable and profile', async t => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.root, 'resources/legacy'), { recursive: true });
  await fs.writeFile(path.join(f.root, 'resources/legacy/old.py'), 'legacy');
  const retired = path.join(f.root, '.soduwork-retired/nsOLD.tmp-00000000-0000-4000-8000-000000000000/resources');
  await fs.mkdir(retired, { recursive: true }); await fs.writeFile(path.join(retired, 'old.py'), 'retired');
  assert.ok(f.resource.length > 400);
  const result = await cleanResources(f.root, installation);
  assert.equal(result.removedResources.length, 3);
  await assert.rejects(fs.access(f.resource), { code: 'ENOENT' });
  assert.equal(await fs.readFile(f.executable, 'utf8'), 'fixture');
  assert.equal(await fs.readFile(path.join(f.outside, 'sentinel'), 'utf8'), 'keep');
});

test('confirmed profile cleanup validates all boundaries before deleting installation resources', async t => {
  const f = await fixture(t), appData = path.join(f.parent, 'Roaming'), productName = 'SoduWork isolated test';
  const profile = path.join(appData, productName), linked = path.join(profile, 'external');
  await fs.mkdir(profile, { recursive: true }); await fs.writeFile(path.join(profile, 'sentinel'), 'local data');
  const previous = process.env.APPDATA; process.env.APPDATA = appData;
  t.after(() => { if (previous === undefined) delete process.env.APPDATA; else process.env.APPDATA = previous; });
  await assert.rejects(cleanResources(f.root, installation, f.root, { appData: f.outside, productName }), /current account/);
  await fs.symlink(f.outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(cleanResources(f.root, installation, f.root, { appData, productName }), /contains a link/);
  assert.equal(await fs.readFile(f.resource, 'utf8'), 'fixture');
  assert.equal(await fs.readFile(path.join(profile, 'sentinel'), 'utf8'), 'local data');
  await fs.unlink(linked);
  const result = await cleanResources(f.root, installation, f.root, { appData, productName });
  assert.deepEqual(result.removedUserData, { target: profile, removed: true });
  await assert.rejects(fs.access(profile), { code: 'ENOENT' });
  await assert.rejects(fs.access(f.resource), { code: 'ENOENT' });
  assert.equal(await fs.readFile(f.executable, 'utf8'), 'fixture');
  assert.equal(await fs.readFile(path.join(f.outside, 'sentinel'), 'utf8'), 'keep');
});
test('the native helper distinguishes local-data permission failures from other cleanup failures', async t => {
  for (const [operation, code, exitCode] of [
    ['data-scan', 'EPERM', 5], ['data-remove', 'EACCES', 5],
    ['data-scan', 'EIO', 2], ['install-scan', 'EPERM', 2],
  ]) await t.test(operation + ': ' + code, async t => {
    const f = await fixture(t), appData = path.join(f.parent, 'Roaming'), productName = 'SoduWork isolated test';
    const profile = path.join(appData, productName);
    await fs.mkdir(profile, { recursive: true }); await fs.writeFile(path.join(profile, 'sentinel'), 'local data');
    const method = operation === 'data-remove' ? 'rm' : 'readdir';
    const blocked = operation === 'install-scan' ? f.root : profile, original = fs[method];
    const message = code + ': fixture access failure';
    t.mock.method(fs, method, async (file, ...options) => {
      if (file === blocked) throw Object.assign(new Error(message), { code, path: file });
      return original(file, ...options);
    });
    // Run the actual CLI with its own installation identity and isolated APPDATA.
    const helper = require.resolve('../build/uninstall-resources.cjs'), helperModule = { exports: {} };
    const helperRequire = require('node:module').createRequire(helper); helperRequire.main = helperModule;
    const runtime = { execPath: process.execPath, env: { APPDATA: appData },
      argv: [process.execPath, helper, f.root, f.root, appData, productName,
        installation.executableName, installation.uninstallerName, installation.mode] };
    const errors = [];
    await require('node:vm').runInNewContext(await fs.readFile(helper, 'utf8'), {
      require: helperRequire, module: helperModule, process: runtime,
      console: { log: () => assert.fail('A failed cleanup must not report success'), error: value => errors.push(value) },
    }, { filename: helper });
    assert.equal(runtime.exitCode, exitCode);
    assert.deepEqual(errors, [message]);
    assert.equal(await fs.readFile(f.resource, 'utf8'), 'fixture');
    assert.equal(await fs.readFile(path.join(profile, 'sentinel'), 'utf8'), 'local data');
    assert.equal(await fs.readFile(path.join(f.outside, 'sentinel'), 'utf8'), 'keep');
  });
});

test('foreign products and traversal pointers are rejected before removal', async t => {
  const f = await fixture(t);
  await assert.rejects(cleanResources(f.root, { ...installation, executableName: 'foreign.exe' }), /Missing installation/);
  await fs.writeFile(path.join(f.root, '.soduwork-active'), '..');
  await assert.rejects(cleanResources(f.root, installation), /Invalid installed version/);
  assert.equal(await fs.readFile(f.resource, 'utf8'), 'fixture');
});
test('the standalone helper can use the previous committed payload without a working Electron', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.root, '.soduwork-previous'), path.basename(f.payload));
  await fs.writeFile(path.join(f.root, '.soduwork-active'), 'nsDEAD.tmp');
  const result = require('node:child_process').spawnSync(process.execPath, [
    require.resolve('../build/uninstall-resources.cjs'), f.root, f.root, '', 'fixture',
    installation.executableName, installation.uninstallerName, installation.mode,
  ], { encoding: 'utf8', env: { ...process.env, SODUWORK_UNINSTALL_ID: '' } });
  assert.equal(result.status, 73, result.stderr);
  assert.equal(result.stdout, '');
  const native = await fs.readFile(path.join(__dirname, '../build/uninstall-resources.nsh'), 'utf8');
  assert.ok(native.includes('${If} $0 != ' + result.status));
  await assert.rejects(fs.access(f.resource), { code: 'ENOENT' });
  assert.equal(await fs.readFile(f.executable, 'utf8'), 'fixture');
  assert.equal(await fs.readFile(path.join(f.outside, 'sentinel'), 'utf8'), 'keep');
});
for (const missing of ['.soduwork-launcher', '.soduwork-active', '.soduwork-release', 'fixture.exe']) {
  test('matching registry identity recovers a missing ' + missing, async t => {
    const f = await fixture(t), bound = await bindIdentity(f.root);
    await fs.unlink(path.join(['.soduwork-launcher', '.soduwork-active'].includes(missing) ? f.root : f.payload, missing));
    await assert.rejects(cleanResources(f.root, installation), /Missing installation/);
    assert.equal(await fs.readFile(f.resource, 'utf8'), 'fixture');
    await cleanResources(f.root, bound);
    await assert.rejects(fs.access(f.resource), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(f.outside, 'sentinel'), 'utf8'), 'keep');
  });
}
test('untrusted recovery leaves both installation and confirmed user data untouched', async t => {
  const f = await fixture(t), bound = await bindIdentity(f.root);
  const user = { appData: f.parent, productName: 'profile' };
  const previous = process.env.APPDATA;
  process.env.APPDATA = f.parent;
  t.after(() => { if (previous === undefined) delete process.env.APPDATA; else process.env.APPDATA = previous; });
  await fs.unlink(path.join(f.root, '.soduwork-launcher'));
  const reject = (options, pattern) => assert.rejects(cleanResources(f.root, options, f.root, user), pattern);
  await reject({ ...bound, registeredId: registeredId.replace('ce8a', 'abcd') }, /identity mismatch/);
  await reject({ ...bound, mode: 'all' }, /scope mismatch/);
  await fs.unlink(path.join(f.root, '.soduwork-active'));
  await reject(bound, /Missing launcher/);
  await fs.writeFile(path.join(f.root, '.soduwork-previous'), '../profile');
  await reject(bound, /Invalid installed version/);
  await fs.writeFile(path.join(f.root, '.soduwork-previous'), path.basename(f.payload));
  await fs.symlink(f.outside, path.join(f.root, 'foreign'), 'junction');
  await reject(bound, /contains a link/);
  assert.equal(await fs.readFile(f.resource, 'utf8'), 'fixture');
  assert.equal(await fs.readFile(path.join(f.outside, 'sentinel'), 'utf8'), 'keep');
});
test('failed first migration can clean with its preserved flat-layout Electron', async t => {
  const f = await fixture(t), recovery = path.join(f.root, 'SoduWork.previous.exe');
  await fs.writeFile(recovery, 'original'); await fs.unlink(path.join(f.root, '.soduwork-active'));
  await cleanResources(f.root, installation);
  await assert.rejects(fs.access(f.resource), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(f.outside, 'sentinel'), 'utf8'), 'keep');
});
test('an active payload with its historical executable filename can be cleaned', async t => {
  const f = await fixture(t), historical = path.join(f.payload, 'SoduWork.exe');
  await fs.rename(f.executable, historical);
  await cleanResources(f.root, installation);
  await assert.rejects(fs.access(f.resource), { code: 'ENOENT' });
});
test('junctions inside resources or another install folder preserve both trees', async t => {
  const f = await fixture(t), link = path.join(f.root, 'foreign');
  await fs.symlink(f.outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(cleanResources(f.root, installation), /contains a link/);
  assert.equal(await fs.readFile(f.resource, 'utf8'), 'fixture');
  await fs.unlink(link);
  await fs.symlink(f.outside, path.join(f.payload, 'resources/foreign'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(cleanResources(f.root, installation), /contains a link/);
  assert.equal(await fs.readFile(f.resource, 'utf8'), 'fixture');
  assert.equal(await fs.readFile(path.join(f.outside, 'sentinel'), 'utf8'), 'keep');
});
test('linked installation roots are rejected before removal', async t => {
  const f = await fixture(t), link = path.join(f.parent, 'linked-install');
  await fs.symlink(f.root, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(cleanResources(link, installation), /must not be a link/);
  assert.equal(await fs.readFile(f.resource, 'utf8'), 'fixture');
});
test('a foreign I/O root is rejected before removing resources from either tree', async t => {
  const f = await fixture(t);
  await assert.rejects(cleanResources(f.root, installation, f.outside), /same installation/);
  assert.equal(await fs.readFile(f.resource, 'utf8'), 'fixture');
  assert.equal(await fs.readFile(path.join(f.outside, 'sentinel'), 'utf8'), 'keep');
});
test('verified short-root I/O removes longer retired Unicode resources without weakening root checks', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t), root = path.join(f.parent, 'installed-' + 'long-installation-'.repeat(4));
  await fs.rename(f.root, root);
  try {
    const query = require('node:child_process').spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);$f=New-Object -ComObject Scripting.FileSystemObject;[Console]::Write($f.GetFolder($env:SODUWORK_TEST_ROOT).ShortPath)'],
      { env: { ...process.env, SODUWORK_TEST_ROOT: root }, windowsHide: true, encoding: 'utf8', timeout: 10000 });
    assert.equal(query.status, 0, query.stderr);
    const alias = query.stdout.trim();
    assert.ok(path.isAbsolute(alias), 'Windows must return an absolute I/O spelling');
    // 8.3 generation is a per-volume policy, not a Windows guarantee. An
    // unchanged spelling cannot exercise the shorter-alias success contract.
    // Root rejection and unreadable-path fail-closed behavior remain separate,
    // unconditional tests; never change filesystem policy to satisfy this case.
    if (alias.length >= root.length) return t.skip('The temporary volume does not provide a shorter native 8.3 alias');
    const relative = path.join('.soduwork-retired/nsOLD.tmp-00000000-0000-4000-8000-000000000000/resources',
      ...Array(12).fill('中文资源abcdefghijklmnop'), 'requirements.txt');
    assert.ok(path.join(root, relative).length > 460);
    await fs.mkdir(path.dirname(path.join(alias, relative)), { recursive: true });
    await fs.writeFile(path.join(alias, relative), 'deep retired resource');
    await assert.rejects(cleanResources(root, installation, f.outside), /same installation/);
    await cleanResources(root, installation, alias);
    await assert.rejects(fs.access(path.join(alias, relative)), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(f.outside, 'sentinel'), 'utf8'), 'keep');
  } finally {
    // Restore the owned fixture's original short spelling before its cleanup
    // hook runs, including on volumes where no native short alias exists.
    assert.equal(path.dirname(root), f.parent);
    assert.equal(path.dirname(f.root), f.parent);
    await fs.rename(root, f.root);
  }
});
test('when no shorter alias exists an inaccessible path fails before any resource deletion', async t => {
  const f = await fixture(t), original = fs.lstat;
  t.mock.method(fs, 'lstat', async (file, ...options) => {
    if (String(file) === f.resource) throw Object.assign(new Error('Filesystem path is inaccessible'), { code: 'UNKNOWN' });
    return original(file, ...options);
  });
  // GetFullPathName /SHORT can return the original spelling when 8.3 names
  // are unavailable. An unreadable descendant must not become a partial pass.
  await assert.rejects(cleanResources(f.root, installation, f.root), { code: 'UNKNOWN' });
  assert.equal(await fs.readFile(f.resource, 'utf8'), 'fixture');
  assert.equal(await fs.readFile(path.join(f.outside, 'sentinel'), 'utf8'), 'keep');
});
