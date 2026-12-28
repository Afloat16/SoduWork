'use strict';

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const path = require('node:path');
// Inspect the actual bundle, including app.asar as a single sealed file.
const fs = process.versions.electron ? require('original-fs') : require('node:fs');
const fsp = fs.promises;
const { parseVersion } = require('./client-update-contract');

function execute(file, args, options) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, options, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout, stderr });
    });
    child.stdin?.end();
  });
}

function check(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { invalidPackage: true });
}

async function snapshot(installer, image, sha256) {
  check((await fsp.lstat(installer)).isFile(), 'Invalid macOS installer');
  // Never mount a mutable cache pathname after verifying it. A private clone
  // also prevents hdiutil reusing a disk image already opened in Finder.
  await fsp.copyFile(installer, image, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
  if (process.platform !== 'win32') await fsp.chmod(image, 0o400);
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(image)) hash.update(chunk);
  check(hash.digest('hex') === sha256, 'macOS installer digest mismatch');
}

async function checkBundleTree(bundle) {
  check((await fsp.lstat(bundle)).isDirectory() && await fsp.realpath(bundle) === bundle,
    'Invalid macOS application path');
  // Frameworks use relative links through Versions/Current. Check both the
  // written destination and the fully resolved chain before moving the app.
  const inside = target => target === bundle || target.startsWith(bundle + path.sep);
  for (const entry of await fsp.readdir(bundle, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() || entry.isDirectory()) continue;
    check(entry.isSymbolicLink(), 'Unsupported file in macOS application');
    const link = path.join(entry.parentPath, entry.name);
    const target = await fsp.readlink(link);
    check(!path.isAbsolute(target) && inside(path.resolve(entry.parentPath, target)) &&
      inside(await fsp.realpath(link)), 'Symbolic link escapes macOS application');
  }
}

async function signature(run, bundle, architecture) {
  const { stderr } = await run('/usr/bin/codesign', ['-d', '--verbose=4', '--architecture', architecture, bundle]);
  const team = /^TeamIdentifier=(.+)$/m.exec(stderr)?.[1];
  const cdHash = /^CDHash=([a-f0-9]{40})$/m.exec(stderr)?.[1];
  const identifier = /^Identifier=(.+)$/m.exec(stderr)?.[1];
  check(cdHash && identifier && /^Format=.*Mach-O/m.test(stderr) &&
    (/^[A-Z0-9]{10}$/.test(team) || (team === 'not set' && /^Signature=adhoc$/m.test(stderr))),
    'Invalid macOS signing identity');
  return { team, cdHash, identifier };
}

async function verify(run, current, staged, version, arch, currentVersion) {
  const architecture = arch === 'x64' ? 'x86_64' : 'arm64';
  async function field(bundle, key) {
    const plist = path.join(bundle, 'Contents', 'Info.plist');
    const { stdout } = await run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist]);
    return stdout.trim();
  }
  const identifier = await field(current, 'CFBundleIdentifier');
  if (currentVersion) {
    check(await field(current, 'CFBundleShortVersionString') === currentVersion, 'Installed macOS version changed');
  }
  check(identifier && await field(staged, 'CFBundleIdentifier') === identifier &&
    await field(staged, 'CFBundleShortVersionString') === version, 'Unexpected macOS application or version');
  const previous = await signature(run, current, architecture);
  const next = await signature(run, staged, architecture);
  check(previous.identifier === identifier && next.identifier === identifier, 'Unexpected macOS signing identifier');
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', staged], 180000);
  // A self-hosted ad hoc build relies on the signed manifest for publisher
  // authentication. A Developer ID installation must never lose or change its
  // team. Test the certificate chain, not just the displayed team string.
  check(previous.team === 'not set' || previous.team === next.team, 'macOS signing team changed');
  if (next.team !== 'not set') {
    const requirement = 'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists' +
      ' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' +
      ' and certificate leaf[subject.OU] = "' + next.team + '"';
    await run('/usr/bin/codesign', ['--verify', '--strict', '-R=' + requirement, staged], 90000);
  }
  return next.cdHash;
}

async function stage({ installer, bundlePath, version, currentVersion, arch, sha256, directory, execute: exec = execute }) {
  const run = (file, args, timeout = 20000) => exec(file, args, {
    timeout, killSignal: 'SIGKILL', encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' },
  });
  let stageRoot, media, image, mount;
  let mounted = false;
  let verifying = true;
  let result, failure;
  try {
    check([installer, bundlePath, directory].every(p => typeof p === 'string' && path.isAbsolute(p)) &&
      /\.dmg$/i.test(installer) && /\.app$/i.test(bundlePath) && parseVersion(version) &&
      ['arm64', 'x64'].includes(arch) && /^[a-f0-9]{64}$/.test(sha256), 'Invalid macOS update inputs');
    const work = await fsp.lstat(directory);
    check(work.isDirectory() && (process.platform === 'win32' || (!(work.mode & 0o077) && work.uid === process.getuid())) &&
      (await fsp.lstat(bundlePath)).isDirectory() && await fsp.realpath(bundlePath) === bundlePath,
      'Invalid macOS staging location');
    const root = await fsp.realpath(directory);
    verifying = false;
    media = await fsp.mkdtemp(path.join(root, 'media-'));
    image = path.join(media, 'update.dmg');
    mount = path.join(media, 'volume');
    await snapshot(installer, image, sha256);
    stageRoot = await fsp.mkdtemp(path.join(path.dirname(bundlePath), '.soduwork-update-'));
    const stagedBundle = path.join(stageRoot, path.basename(bundlePath));
    await fsp.mkdir(mount, { mode: 0o700 });
    await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, image], 90000);
    mounted = true;
    const source = path.join(mount, path.basename(bundlePath));
    verifying = true;
    await checkBundleTree(source);
    verifying = false;
    await run('/usr/bin/ditto', [source, stagedBundle], 180000);
    verifying = true;
    await checkBundleTree(stagedBundle);
    const cdHash = await verify(run, bundlePath, stagedBundle, version, arch, currentVersion);
    result = { stageRoot, stagedBundle, cdHash };
  } catch (error) {
    failure = error;
    if (verifying && !['EACCES', 'EPERM', 'ENOSPC', 'EROFS'].includes(error.code)) failure.invalidPackage = true;
  }
  try {
    // A killed attach can leave its mount behind even without a success exit.
    if (mounted || (mount && await fsp.stat(mount).then(async stat =>
      stat.dev !== (await fsp.stat(directory)).dev, () => false))) {
      try { await run('/usr/bin/hdiutil', ['detach', mount]); }
      catch { await run('/usr/bin/hdiutil', ['detach', mount, '-force']); }
    }
  } catch (error) { failure ||= error; }
  // Never recursively remove a potentially mounted volume.
  if (mount) await fsp.rmdir(mount).catch(() => {});
  if (image) await fsp.unlink(image).catch(() => {});
  if (media) await fsp.rmdir(media).catch(() => {});
  if (!failure) return result;
  if (stageRoot) await fsp.rm(stageRoot, { recursive: true, force: true }).catch(() => {});
  if (!failure.invalidPackage) failure.manualFallback = true;
  throw failure;
}

module.exports = { stage };
