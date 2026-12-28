'use strict';

// Optional macOS smoke test: node e2e/update-macos-automatic.cjs
// Both app versions and the only DMG used by this test live in a private scratch directory.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const before = '1.0.0', after = '1.0.1';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
const inode = directory => fs.lstatSync(directory, { bigint: true }).ino.toString();
const staging = bundle => fs.readdirSync(path.dirname(bundle)).filter(name => name.startsWith('.soduwork-update-'));

// This same file is the packaged main process in both fixtures. Launch Services
// starts the new version without the environment or arguments of the test runner.
async function runFixture() {
  const { app, BrowserWindow } = require('electron');
  const { scratch, client, bundle, root, installer, rollback } = read(path.join(__dirname, 'fixture.json'));
  const profile = path.dirname(root);
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.setAppLogsPath(path.join(scratch, 'logs'));
  app.dock?.hide();
  try {
    assert.equal(process.env.SODUWORK_USER_DATA, profile, 'Launch Services must preserve custom profiles');
    await app.whenReady();
    assert.equal(app.isPackaged, true);
    assert.equal(path.resolve(process.execPath, '../../..'), bundle);
    const receipt = path.join(scratch, 'receipt.json');
    if (rollback && app.getVersion() === after) {
      // Simulate a startup failure before a usable workspace exists.
      write(path.join(scratch, 'interrupted.json'), { installed: inode(bundle) });
      app.exit(1);
      return;
    }
    const win = new BrowserWindow({ show: false });
    await win.loadURL('about:blank');
    const handoff = require(path.join(client, 'main/update-macos-handoff.cjs'));
    if (app.getVersion() === after) await handoff.acknowledge(root, read(receipt).id, bundle);
    const { createLocalScheduleInstallation } = require(path.join(client, 'main/local-schedule-installation.js'));
    const installation = createLocalScheduleInstallation(app);
    assert.equal(installation.isCurrent(), true);
    assert.equal(installation.resetId, null, 'automatic replacement must preserve the installation identity');
    if (!fs.existsSync(receipt)) {
      assert.equal(app.getVersion(), before);
      const hash = createHash('sha256');
      for await (const chunk of fs.createReadStream(installer)) hash.update(chunk);
      const prepared = await handoff.prepare({
        installer, bundlePath: bundle, targetBundlePath: bundle, root,
        launchTimeoutMs: rollback ? 10000 : 60000,
        update: { version: after, arch: process.arch, sha256: hash.digest('hex'), currentVersion: before },
      });
      const stages = staging(bundle);
      assert.equal(stages.length, 1);
      write(receipt, { id: path.basename(path.dirname(prepared.resultPath)),
        staged: inode(path.join(path.dirname(bundle), stages[0], path.basename(bundle))) });
      app.once('quit', prepared.commit);
    } else {
      assert.equal(app.getVersion(), rollback ? before : after);
      app.once('quit', () => write(path.join(scratch, 'relaunch.json'), {
        version: app.getVersion(), executable: process.execPath, profile: app.getPath('userData'),
      }));
    }
    app.quit();
  } catch (error) {
    write(path.join(scratch, 'failure.json'), { error: error.stack });
    app.exit(1);
  }
}

function command(program, args, options = {}) {
  return execFileSync(program, args, { encoding: 'utf8', timeout: 240000, stdio: 'pipe', ...options });
}

function buildApp(config, destination, version) {
  const { client, product, identifier } = config;
  const contents = path.join(destination, 'Contents');
  const binaries = path.join(contents, 'MacOS');
  const plist = path.join(contents, 'Info.plist');
  const app = path.join(contents, 'Resources', 'app');
  command('/usr/bin/ditto', [path.join(client, 'node_modules/electron/dist/Electron.app'), destination]);
  fs.renameSync(path.join(binaries, 'Electron'), path.join(binaries, product));
  for (const [key, value] of Object.entries({
    CFBundleDisplayName: product, CFBundleName: product, CFBundleExecutable: product,
    CFBundleIdentifier: identifier, CFBundleShortVersionString: version, CFBundleVersion: version,
  })) command('/usr/bin/plutil', ['-replace', key, '-string', value, plist]);
  command('/usr/bin/plutil', ['-insert', 'LSUIElement', '-bool', 'true', plist]);
  command('/usr/bin/clang', ['-O2', path.join(client, 'scripts/macos-update-swap.c'),
    '-o', path.join(binaries, 'soduwork-update-swap')]);
  fs.mkdirSync(app);
  write(path.join(app, 'package.json'), { name: product, version, main: 'index.cjs' });
  write(path.join(app, 'fixture.json'), config);
  fs.copyFileSync(__filename, path.join(app, 'index.cjs'));
  command('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', destination]);
  command('/usr/bin/codesign', ['--verify', '--strict', '--deep', destination]);
}

async function run(rollback) {
  const token = randomBytes(6).toString('hex');
  const product = 'UpdateFixture' + token;
  // Launch Services writes Cocoa defaults outside Electron's isolated userData.
  // Only ever clean up the random domain created by this particular test.
  const identifier = 'org.soduwork.updatefixture.' + token;
  const preferences = path.join(os.homedir(), 'Library/Preferences', identifier + '.plist');
  assert.ok(!fs.lstatSync(preferences, { throwIfNoEntry: false }));
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'macos-update-e2e-')));
  const root = path.join(scratch, 'profile', 'client-updates');
  const media = path.join(scratch, 'image-source');
  const installer = path.join(root, product + '.dmg');
  const bundle = path.join(scratch, 'Test Install', product + '.app');
  const executable = path.join(bundle, 'Contents/MacOS', product);
  const config = { scratch, root, bundle, installer, client: path.resolve(__dirname, '..'), product, identifier, rollback };
  const failure = path.join(scratch, 'failure.json');
  try {
    for (const dir of [root, media, path.dirname(bundle)]) fs.mkdirSync(dir, { recursive: true });
    buildApp(config, bundle, before);
    buildApp(config, path.join(media, path.basename(bundle)), after);
    const original = inode(bundle);
    command('/usr/bin/hdiutil', ['create', '-quiet', '-fs', 'HFS+', '-format', 'UDRO',
      '-volname', product, '-srcfolder', media, installer]);
    const env = { ...process.env, SODUWORK_USER_DATA: path.dirname(root) };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    command(executable, [], { cwd: scratch, env });
    const { id, staged } = read(path.join(scratch, 'receipt.json'));
    const state = path.join(root, id);
    const result = path.join(state, 'result.json');
    const launch = path.join(scratch, 'relaunch.json');
    const expected = { status: rollback ? 'rolled-back' : 'launched', revealed: false };
    const version = rollback ? before : after;
    const deadline = Date.now() + 150000;
    while (Date.now() < deadline) {
      if (fs.existsSync(failure)) throw new Error(read(failure).error);
      if (fs.existsSync(result)) {
        assert.deepEqual(read(result), expected);
        if (fs.existsSync(launch) && !staging(bundle).length) break;
      }
      await delay(150);
    }
    assert.ok(fs.existsSync(result) && fs.existsSync(launch), 'missing launch acknowledgement');
    assert.deepEqual(read(result), expected);
    assert.deepEqual(read(launch), { version, executable, profile: path.dirname(root) });
    assert.notEqual(staged, original);
    if (rollback) assert.deepEqual(read(path.join(scratch, 'interrupted.json')), { installed: staged });
    assert.equal(inode(bundle), rollback ? original : staged);
    assert.deepEqual(staging(bundle), []);
    assert.ok(!fs.readdirSync(state).some(name => name.startsWith('media-')));
    assert.equal(command('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-',
      path.join(bundle, 'Contents/Info.plist')]).trim(), version);
    console.log('PASS macOS Electron ' + before + ' → ' + after + ' ' + expected.status + ', relaunch and cleanup');
  } catch (error) {
    if (fs.existsSync(failure)) throw new Error(read(failure).error);
    throw error;
  } finally {
    // Never recurse through a disk image if the system could not detach it.
    for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      if (!name.startsWith('macos-handoff-')) continue;
      const state = path.join(root, name);
      for (const entry of fs.readdirSync(state)) {
        if (!entry.startsWith('media-')) continue;
        const mount = path.join(state, entry, 'volume');
        const volume = fs.statSync(mount, { throwIfNoEntry: false });
        if (volume && volume.dev !== fs.statSync(state).dev) command('/usr/bin/hdiutil', ['detach', mount]);
      }
    }
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(preferences, { force: true });
  }
}

if (process.platform !== 'darwin') console.log('SKIP macOS only');
else if (process.versions.electron) void runFixture();
else run(false).then(() => run(true)).catch(error => { console.error(error); process.exitCode = 1; });
