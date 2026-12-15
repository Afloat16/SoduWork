'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const VERSION = /^ns[a-z0-9]+\.tmp$/i;
const RETIRED = /^ns[a-z0-9]+\.tmp-[a-f0-9-]{36}$/i;

async function realDirectory(directory) {
  const stat = await fs.lstat(directory);
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'Uninstall directory must not be a link');
}
async function regularFile(file) {
  const stat = await fs.lstat(file);
  assert.ok(stat.isFile() && !stat.isSymbolicLink(), 'Uninstall marker must be a regular file');
}
async function inspectTree(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name), stat = await fs.lstat(file);
    // The following native removal also walks the remaining shallow folders.
    // Refuse all junctions/symlinks before deleting anything, including links
    // outside resources, so it cannot cross the installation's boundary.
    assert.ok(!stat.isSymbolicLink(), 'Uninstall tree contains a link: ' + file);
    if (stat.isDirectory()) await inspectTree(file);
  }
}
async function cleanUserData(appData, productName) {
  assert.ok(typeof appData === 'string' && path.isAbsolute(appData), 'Application data root must be absolute');
  assert.ok(process.env.APPDATA && path.isAbsolute(process.env.APPDATA), 'Current account application data is unavailable');
  assert.equal(path.resolve(appData).toLowerCase(), path.resolve(process.env.APPDATA).toLowerCase(),
    'Cleanup is limited to the current account application data');
  assert.ok(typeof productName === 'string' && productName.length > 0 && productName.length <= 100 &&
    !/[\\/:*?"<>|\x00-\x1f]/.test(productName) && !/[. ]$/.test(productName) && productName !== '.',
  'Application data name must be one directory component');
  const root = path.resolve(appData), target = path.join(root, productName);
  assert.notEqual(path.dirname(root), root, 'Application data cannot be a filesystem root');
  for (let current = root; ; current = path.dirname(current)) {
    await realDirectory(current);
    if (path.dirname(current) === current) break;
  }
  const stat = await fs.lstat(target).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) return { target, removed: false };
  await realDirectory(target);
  await inspectTree(target);
  await fs.rm(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
  return { target, removed: true };
}
async function optionalFile(file) {
  try { await regularFile(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
async function marker(root, name) {
  const file = path.join(root, name);
  if (!await optionalFile(file)) return null;
  assert.ok((await fs.stat(file)).size <= 128, 'Oversized installation marker: ' + name);
  return fs.readFile(file, 'utf8');
}
async function committedPayload(root, pointer, executableName) {
  const token = await marker(root, pointer);
  if (!token) return false;
  assert.match(token, VERSION, 'Invalid installed version pointer: ' + pointer);
  const versions = path.join(root, '.soduwork-versions');
  const payload = path.join(versions, token);
  try {
    await realDirectory(versions);
    await realDirectory(payload);
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  if (!await optionalFile(path.join(payload, '.soduwork-release'))) return false;
  return await optionalFile(path.join(payload, executableName)) ||
    (executableName !== 'SoduWork.exe' && await optionalFile(path.join(payload, 'SoduWork.exe')));
}

// NSIS has checked the registered path, uninstall command and account scope.
// Never execute anything discovered here, even in a previously committed version.
async function verifyInstallation(root, { executableName, uninstallerName, mode, registeredId }) {
  for (const name of [executableName, uninstallerName]) {
    assert.match(name, /^[^\\/:*?"<>|\x00-\x1f]+\.exe$/i, 'Invalid installation filename');
  }
  assert.ok(mode === 'CurrentUser' || mode === 'all', 'Invalid installation scope');
  await regularFile(path.join(root, uninstallerName));
  const launcher = await marker(root, '.soduwork-launcher');
  const scope = await marker(root, '.soduwork-install-mode');
  assert.ok(scope === null || scope === mode, 'Installation scope mismatch');
  const identity = await marker(root, '.soduwork-install-id');
  const [id, origin] = identity?.split(/\r?\n/) || [];
  if (registeredId && identity !== null) assert.equal(id, registeredId, 'Installation identity mismatch');
  const bound = !!registeredId && id === registeredId && scope === mode &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id.replace(/^\{(.+)\}$/, '$1')) &&
    ['fresh', 'inherited'].includes(origin);
  const payload = await committedPayload(root, '.soduwork-active', executableName) ||
    await committedPayload(root, '.soduwork-previous', executableName);
  if (launcher === '1') {
    if (payload) return;
    // An interrupted migration can predate both the ID binding and the pointer.
    if (await optionalFile(path.join(root, 'SoduWork.previous.exe'))) return;
  }
  // Recover one missing piece of evidence only when the installer recorded the
  // same ID in this registry hive and on disk. Never guess from directory names.
  assert.ok(bound, 'Missing installation evidence or recovery identity');
  await regularFile(path.join(root, executableName));
  await realDirectory(path.join(root, '.soduwork-versions'));
  assert.ok(launcher === '1' || (!launcher && payload), 'Missing launcher and committed payload');
}

async function cleanResources(requestedRoot, installation, ioRoot = requestedRoot, userData) {
  assert.ok(path.isAbsolute(requestedRoot), 'Uninstall root must be absolute');
  const requested = path.resolve(requestedRoot);
  assert.notEqual(path.dirname(requested), requested, 'Cannot uninstall a filesystem root');
  // Accept Windows 8.3 spellings, but never resolve a linked parent into a
  // different tree. Check the entire ancestry before canonicalizing aliases.
  for (let current = requested; ; current = path.dirname(current)) {
    await realDirectory(current);
    if (path.dirname(current) === current) break;
  }
  const canonicalRoot = await fs.realpath(requested);
  assert.ok(path.isAbsolute(ioRoot), 'Uninstall I/O root must be absolute');
  const root = path.resolve(ioRoot);
  for (let current = root; ; current = path.dirname(current)) {
    await realDirectory(current);
    if (path.dirname(current) === current) break;
  }
  assert.equal((await fs.realpath(root)).toLowerCase(), canonicalRoot.toLowerCase(),
    'Uninstall I/O alias must identify the same installation');
  await verifyInstallation(root, installation).catch(error => {
    error.exitCode = 3;
    throw error;
  });
  await inspectTree(root);
  const versions = path.join(root, '.soduwork-versions');
  const targets = [];
  async function addResources(payload) {
    const resources = path.join(payload, 'resources');
    const stat = await fs.lstat(resources).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!stat) return;
    assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'Resources must be a real directory');
    assert.ok(resources.startsWith(root + path.sep));
    targets.push(resources);
  }
  await addResources(root); // Resources retained from the legacy flat layout.
  for (const [folder, pattern] of [[versions, VERSION], [path.join(root, '.soduwork-retired'), RETIRED]]) {
    const entries = await fs.readdir(folder, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return []; throw error;
    });
    for (const entry of entries) if (entry.isDirectory() && pattern.test(entry.name)) {
      await addResources(path.join(folder, entry.name));
    }
  }
  // The optional target comes only from the confirmed native wizard. The
  // current-account check never follows a custom SODUWORK_USER_DATA location.
  const removedUserData = userData ? await cleanUserData(userData.appData, userData.productName).catch(error => {
    // Tell the native wizard to offer an administrator retry only for local data.
    if (error.code === 'EACCES' || error.code === 'EPERM') error.exitCode = 5;
    throw error;
  }) : null;
  // Keep the verified native short alias for I/O. Expanding it back to the
  // canonical spelling can hit path limits in Windows filesystem filters even
  // though the same long Unicode resource is accessible through its alias.
  // Keep executable/DLL files for the native uninstaller after this process
  // exits. User profiles are outside these explicitly selected payload trees.
  for (const resources of targets) {
    await realDirectory(path.dirname(resources));
    await realDirectory(resources);
    await fs.rm(resources, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
  }
  return { root: canonicalRoot, ioRoot: root, removedResources: targets, removedUserData };
}
module.exports = { cleanResources, cleanUserData };
if (require.main === module) {
  const [, , root, ioRoot, appData, productName, executableName, uninstallerName, mode] = process.argv;
  const installation = { executableName, uninstallerName, mode, registeredId: process.env.SODUWORK_UNINSTALL_ID };
  cleanResources(root, installation, ioRoot || root, appData ? { appData, productName } : undefined)
    // A dedicated exit code confirms completion even when silent NSIS loses
    // stdout. A process that just exits normally must not authorize removal.
    .then(() => { process.exitCode = 73; })
    .catch(error => { console.error(error.message); process.exitCode = error.exitCode || 2; });
}
