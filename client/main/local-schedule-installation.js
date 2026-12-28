'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { rootLauncher } = require('./install-layout');
const { newer } = require('./client-update-contract');

const STATE = 'local-schedule-installation.json';
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const unavailable = { resetId: null, resetAgeMs: () => undefined, isCurrent: () => false };
const RETRYABLE = new Set(['EACCES', 'EAGAIN', 'EBUSY', 'EINTR', 'EIO', 'EMFILE', 'ENFILE', 'ENOSPC', 'EPERM', 'EROFS', 'ETIMEDOUT']);

function optionalJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

function persist(file, value) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function stamp(file) {
  const stat = fs.statSync(file, { bigint: true });
  // The volume's assigned device number can change across reboots.
  return stat.ino + ':' + stat.birthtimeNs;
}

function macIdentity(bundle, executable) {
  return stamp(bundle) + '/' + stamp(executable);
}

function macBundleIdentity(bundle, name) {
  const contents = path.join(bundle, 'Contents');
  const binaries = path.join(contents, 'MacOS');
  const executable = path.join(binaries, name);
  if (![bundle, contents, binaries].every(dir => fs.lstatSync(dir).isDirectory()) ||
      !fs.lstatSync(executable).isFile()) return null;
  return macIdentity(bundle, executable);
}

// A same-volume exchange preserves both the staged bundle's and its executable's
// identities. The helper publishes this receipt only after that exchange.
function macUpgradeIdentity(bundlePath, stagedBundle, version, targetVersion, userData) {
  try {
    if (!newer(targetVersion, version) || !bundlePath.endsWith('.app')) return null;
    const previous = optionalJson(path.join(userData, STATE));
    if (previous?.location !== bundlePath || previous.version !== version ||
        !(previous.resetId === null || UUID.test(previous.resetId))) return null;
    const name = path.basename(bundlePath, '.app');
    const from = macBundleIdentity(bundlePath, name);
    if (!from || from !== previous.identity) return null;
    const to = macBundleIdentity(stagedBundle, name);
    if (!to || to === from) return null;
    return { schema: 1, from, to, location: bundlePath, version, targetVersion, resetId: previous.resetId };
  } catch (error) {
    // Proceeding without a receipt on a transient read failure would reset
    // existing schedules. Let the updater retry before changing the bundle.
    if (RETRYABLE.has(error.code)) throw error;
    return null;
  }
}

function macContinuity(directory) {
  const root = path.join(directory, 'client-updates');
  const file = path.join(root, 'macos-continuity.json');
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return null;
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 4096) return null;
  try { return { file, receipt: optionalJson(file) }; }
  catch (error) {
    if (error instanceof SyntaxError) return { file, receipt: null };
    throw error;
  }
}

function temporaryMacLocation(bundle) {
  const parts = bundle.split(path.sep);
  if (parts.some(part => ['.Trash', '.Trashes', 'AppTranslocation'].includes(part))) return true;
  if (parts[1] !== 'Volumes' || parts.length !== 4) return false;
  // Drag-install disk images provide a link to Applications next to the app.
  try { return fs.readlinkSync(path.join(path.dirname(bundle), 'Applications')) === '/Applications'; }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'EINVAL') return false; throw error; }
}

function windowsStageName(root, pointer) {
  try {
    const name = fs.readFileSync(path.join(root, pointer), 'utf8');
    // The launcher reads one generated directory name without a line ending.
    return name && name !== '.' && !/[\\/:\x00-\x1f]/.test(name) && !name.includes('..') ? name : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function windowsInstallation(executable, env) {
  const stage = path.dirname(executable), versions = path.dirname(stage), location = path.dirname(versions);
  if (!rootLauncher(location, file => fs.statSync(file, { throwIfNoEntry: false })?.isFile())) return null;
  const stageName = path.basename(stage);
  const recovery = env.SODUWORK_LAUNCHER_RECOVERY_PAYLOAD &&
    path.relative(executable, env.SODUWORK_LAUNCHER_RECOVERY_PAYLOAD) === '';
  const read = () => {
    const active = windowsStageName(location, '.soduwork-active');
    let failedStage = '';
    if (recovery) {
      if (active === stageName || windowsStageName(location, '.soduwork-previous') !== stageName) {
        throw new Error('Inactive recovery payload');
      }
      if (active) {
        const directory = path.join(versions, active);
        const file = path.join(directory, path.basename(executable));
        const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
        if (stat?.isFile() && fs.statSync(path.join(directory, '.soduwork-release'), { throwIfNoEntry: false })?.isFile()) {
          // Only the native launcher can observe CreateProcess failing on an otherwise complete stage.
          if (!env.SODUWORK_LAUNCHER_FAILED_ACTIVE || path.relative(file, env.SODUWORK_LAUNCHER_FAILED_ACTIVE) !== '') {
            throw new Error('Active Windows payload has recovered');
          }
          failedStage = [stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.size].join(':');
        }
      }
    } else if (active !== stageName) {
      throw new Error('Inactive Windows payload');
    }
    if (!fs.statSync(path.join(stage, '.soduwork-release')).isFile()) throw new Error('Incomplete Windows payload');
    const marker = path.join(location, '.soduwork-install-id');
    const [guid, origin] = fs.readFileSync(marker, 'utf8').trim().split(/\r?\n/);
    const identity = guid.replace(/^\{(.+)\}$/, '$1').toLowerCase();
    if (!UUID.test(identity) || !['fresh', 'inherited'].includes(origin)) throw new Error('Invalid installation identity');
    return { identity, origin, live: [identity, stamp(executable), failedStage].join('/') };
  };
  return { location, read, installerManaged: true };
}

function installedFiles(platform, executable, env) {
  if (platform === 'win32' && path.basename(path.dirname(path.dirname(executable))) === '.soduwork-versions') {
    return windowsInstallation(executable, env);
  }
  // Portable and AppImage run temporary payloads. Track the distributed file
  // across launches, and the current extraction or mount for process liveness.
  let image;
  if (platform === 'linux' && path.isAbsolute(env.APPIMAGE || '') && path.isAbsolute(env.APPDIR || '') &&
      executable.startsWith(path.resolve(env.APPDIR) + path.sep)) image = env.APPIMAGE;
  if (platform === 'win32' && path.isAbsolute(env.PORTABLE_EXECUTABLE_FILE || '') &&
      path.isAbsolute(env.PORTABLE_EXECUTABLE_DIR || '') &&
      path.relative(env.PORTABLE_EXECUTABLE_DIR, path.dirname(env.PORTABLE_EXECUTABLE_FILE)) === '') {
    // An installed or unpacked client started by a portable process can inherit its environment.
    const unpacked = path.relative(env.TEMP || env.TMP || os.tmpdir(), executable);
    if (unpacked && unpacked !== '..' && !unpacked.startsWith('..' + path.sep) && !path.isAbsolute(unpacked)) {
      image = env.PORTABLE_EXECUTABLE_FILE;
    }
  }
  if (image) {
    const location = path.resolve(image);
    const read = () => {
      const identity = stamp(location);
      return { identity, live: identity + '/' + stamp(executable) };
    };
    return { location, imageFile: location, installerManaged: false, read };
  }
  const mac = platform === 'darwin';
  const location = mac ? path.resolve(executable, '../../..') : executable;
  if (mac && (!location.endsWith('.app') || temporaryMacLocation(location))) return null;
  const read = () => {
    const identity = mac ? macIdentity(location, executable) : stamp(executable);
    return { identity, live: identity };
  };
  return { location, read, installerManaged: false };
}

function createLocalScheduleInstallation(app, {
  executable = process.execPath, platform = process.platform, env = process.env, now = Date.now,
} = {}) {
  if (!app.isPackaged) return { resetId: null, resetAgeMs: () => undefined, isCurrent: () => true };

  const detectedAt = now();
  // A later sample cannot establish the identity of an executable that was inaccessible at launch.
  let launchPayload;
  try { launchPayload = stamp(executable); }
  catch { return unavailable; }

  let guard, launchLive;
  function initialize() {
    const files = installedFiles(platform, executable, env);
    if (!files) return unavailable;
    const { identity, live, origin } = files.read();
    // A profile lock can outlast the running installation. Never adopt its replacement on retry.
    if (stamp(executable) !== launchPayload || (launchLive !== undefined && launchLive !== live)) return unavailable;
    launchLive = live;
    const version = app.getVersion(), directory = app.getPath('userData');
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, STATE);
    const previous = optionalJson(file);
    if (previous !== undefined && (typeof previous?.identity !== 'string' || typeof previous.version !== 'string' ||
      typeof previous.location !== 'string' || !(previous.resetId === null || UUID.test(previous.resetId)))) {
      return unavailable;
    }
    // A missing path seen by the old process is evidence even after that process exits.
    // Keep this separate from the startup record so a retiring process cannot overwrite its successor.
    const tombstone = (id, reset) => path.join(directory, 'local-schedule-removed-' +
      createHash('sha256').update(id + ':' + reset).digest('hex').slice(0, 32));
    const previousTombstone = previous && tombstone(previous.identity, previous.resetId);
    const removed = previousTombstone && fs.statSync(previousTombstone, { throwIfNoEntry: false });
    let reset = false, continuity;
    if (!previous && (platform === 'darwin' || files.installerManaged)) {
      // Existing credentials identify a returning device. Never read their contents.
      const registered = fs.statSync(path.join(directory, 'device-auth.json'), { throwIfNoEntry: false })?.isFile();
      reset = registered && (!files.installerManaged || origin === 'fresh');
    } else if (previous && (previous.identity !== identity || removed)) {
      // A pending DMG alone cannot distinguish an abandoned update from a reinstall.
      const sameInstall = !removed && previous.location === files.location && newer(version, previous.version);
      let upgrade = platform === 'linux' && sameInstall;
      if (platform === 'darwin') {
        continuity = macContinuity(directory);
        const receipt = continuity?.receipt;
        upgrade = sameInstall && receipt?.schema === 1 && receipt.location === files.location &&
          receipt.version === previous.version && receipt.targetVersion === version &&
          receipt.resetId === previous.resetId && receipt.from === previous.identity && receipt.to === identity &&
          macBundleIdentity(files.location, path.basename(executable)) === identity;
      }
      reset = !upgrade;
    }
    const resetId = reset ? randomUUID() : previous?.resetId ?? null;
    const resetDetectedAt = reset ? detectedAt : previous?.resetDetectedAt;
    // Profile access can span an installation replacement. Recheck before publishing or clearing its state.
    if (files.read().live !== live || stamp(executable) !== launchPayload) return unavailable;
    if (!previous || previous.identity !== identity || previous.location !== files.location ||
        previous.version !== version || previous.resetId !== resetId) {
      persist(file, { identity, location: files.location, version, resetId, resetDetectedAt });
    }
    if (removed) fs.rmSync(previousTombstone, { force: true });
    // Keep the receipt across retryable profile errors. Once persisted, the old
    // identity no longer matches even if cleanup fails.
    if (continuity) {
      try { fs.unlinkSync(continuity.file); } catch { /* best effort */ }
    }

    let retired = false;
    function isCurrent() {
      if (retired) return false;
      try { retired = files.read().live !== live; }
      catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
          try {
            // Unmounting an AppImage or cleaning a Portable extraction leaves the distributed file installed.
            if (!files.installerManaged && (!files.imageFile || !fs.statSync(files.imageFile, { throwIfNoEntry: false }))) {
              fs.writeFileSync(tombstone(identity, resetId), '', { mode: 0o600 });
            }
          } catch { /* This process stays retired if its profile is no longer writable. */ }
        } else if (error.code) {
          // A transient I/O or permissions error blocks this claim only.
          return false;
        }
        retired = true;
      }
      return !retired;
    }
    return { resetId, resetDetectedAt, isCurrent };
  }

  function current() {
    if (!guard) {
      try { guard = initialize(); }
      catch (error) { if (!RETRYABLE.has(error.code)) guard = unavailable; }
    }
    return guard || unavailable;
  }

  current();
  return {
    get resetId() { return guard?.resetId ?? null; },
    resetAgeMs() {
      if (!Number.isSafeInteger(guard?.resetDetectedAt)) return undefined;
      const age = now() - guard.resetDetectedAt;
      return Number.isSafeInteger(age) && age >= 0 ? age : undefined;
    },
    isCurrent() { return current().isCurrent(); },
  };
}

module.exports = { createLocalScheduleInstallation, macUpgradeIdentity };
