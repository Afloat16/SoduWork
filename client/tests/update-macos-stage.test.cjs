'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const { stage } = require('../main/update-macos-stage.cjs');

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const version = '1.16.0-beta.2';
const identifier = 'com.example.soduwork.test';
const team = 'ABCDE01234';
const cdHash = '1a'.repeat(20);

async function fixture(t, options = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'stage-macos-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const apps = path.join(root, 'Applications');
  const bundlePath = path.join(apps, "Test Client's.app");
  const installer = path.join(root, 'test update.dmg');
  const directory = await fs.mkdtemp(path.join(root, 'handoff-'));
  await fs.mkdir(bundlePath, { recursive: true });
  await fs.writeFile(installer, 'disk image');
  const calls = [];
  async function execute(file, args, { timeout }) {
    assert.ok(timeout > 0 && timeout <= 180000);
    calls.push([file, ...args]);
    if (file === '/usr/bin/hdiutil') {
      if (args[0] === 'attach') {
        const image = args.at(-1);
        const volume = args[args.indexOf('-mountpoint') + 1];
        assert.ok(path.dirname(image).startsWith(directory + path.sep));
        assert.equal(path.dirname(image), path.dirname(volume));
        for (const flag of ['-readonly', '-nobrowse', '-noautoopen']) assert.ok(args.includes(flag));
        if (options.swapCache) await fs.writeFile(installer, 'changed');
        assert.equal(await fs.readFile(image, 'utf8'), 'disk image');
        const source = path.join(volume, path.basename(bundlePath));
        if (options.populate) await options.populate(source, root);
        else await fs.mkdir(source);
      } else {
        assert.equal(args[0], 'detach');
        if (options.busy && !args.includes('-force')) throw new Error('Resource busy');
        await fs.rm(args[1], { recursive: true });
      }
    } else if (file === '/usr/bin/ditto') {
      if (options.full) throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
      await fs.cp(args[0], args[1], { recursive: true, verbatimSymlinks: true });
    } else if (file === '/usr/bin/plutil') {
      if (args[1] === 'CFBundleShortVersionString') return { stdout: options.version || version };
      assert.equal(args[1], 'CFBundleIdentifier');
      return { stdout: args.at(-1).startsWith(bundlePath + path.sep) ? identifier : options.identifier || identifier };
    } else if (file === '/usr/bin/codesign') {
      if (args[0] === '-d') {
        const old = args.at(-1) === bundlePath;
        const owner = (old ? options.oldTeam : options.team) || team;
        if (!old && options.wrongArch) throw new Error('Unsupported architecture');
        const type = owner === 'not set' ? 'Signature=adhoc' : 'Signature size=1234';
        return { stderr: ['Identifier=' + identifier, 'Format=app bundle with Mach-O thin (arm64)',
          'CDHash=' + cdHash, 'TeamIdentifier=' + owner, type].join('\n') };
      }
      assert.ok(args.includes('--verify') && args.includes('--strict'));
      if (options.badSignature || (options.fakeTeam && args.some(a => a.startsWith('-R=')))) {
        throw new Error('Invalid signature');
      }
    } else assert.fail('Unexpected command ' + file);
    return { stdout: '', stderr: '' };
  }
  const input = { bundlePath, directory, installer, arch: 'arm64', version, sha256: digest('disk image'), execute };
  async function clean() {
    assert.deepEqual(await fs.readdir(directory), []);
    assert.deepEqual(await fs.readdir(apps), [path.basename(bundlePath)]);
  }
  return { root, apps, input, calls, clean };
}

test('macOS staging mounts only a verified snapshot and enforces the original Developer ID', async t => {
  const { apps, input, calls, clean } = await fixture(t, { swapCache: true, busy: true });
  const staged = await stage(input);
  assert.equal(staged.cdHash, cdHash);
  assert.equal(path.dirname(staged.stageRoot), apps);
  assert.match(path.basename(staged.stageRoot), /^\.soduwork-update-[A-Za-z0-9]{6}$/);
  if (process.platform !== 'win32') assert.equal((await fs.stat(staged.stageRoot)).mode & 0o777, 0o700);
  assert.equal(staged.stagedBundle, path.join(staged.stageRoot, path.basename(input.bundlePath)));
  assert.ok((await fs.stat(staged.stagedBundle)).isDirectory());
  assert.ok(calls.some(args => args.includes('--deep') && args.at(-1) === staged.stagedBundle));
  const requirement = calls.flat().find(a => a.startsWith('-R='));
  assert.match(requirement, /anchor apple generic/);
  assert.match(requirement, /certificate leaf\[subject.OU\] = "ABCDE01234"/);
  assert.ok(calls.at(-1).includes('-force'));
  await fs.rm(staged.stageRoot, { recursive: true });
  await clean();
});

test('ad hoc builds still require a valid sealed application of the requested architecture', async t => {
  const { input, calls } = await fixture(t, { oldTeam: 'not set', team: 'not set' });
  await stage({ ...input, arch: 'x64' });
  assert.ok(calls.some(args => args.includes('--architecture') && args.includes('x86_64')));
  assert.ok(calls.some(args => args.includes('--deep')));
  assert.ok(!calls.flat().some(a => a.startsWith('-R=')));
});

test('a changed disk image cannot be mounted or handed off for manual installation', async t => {
  const { input, calls, clean } = await fixture(t);
  await fs.writeFile(input.installer, 'another image');
  await assert.rejects(stage(input), error => error.invalidPackage && !error.manualFallback);
  assert.deepEqual(calls, []);
  await clean();
});

for (const [description, options] of Object.entries({
  'a different application': { identifier: 'com.example.other' },
  'a different version': { version: '1.16.0' },
  'a missing architecture': { wrongArch: true },
  'a broken signature': { badSignature: true },
  'a different publisher': { team: 'ZZZZZ54321' },
  'a forged team': { fakeTeam: true },
  'an ad hoc downgrade': { team: 'not set' },
})) {
  test('macOS staging rejects ' + description + ' and releases the volume', async t => {
    const { input, calls, clean } = await fixture(t, options);
    await assert.rejects(stage(input), error => error.invalidPackage && !error.manualFallback);
    assert.equal(calls.at(-1)[1], 'detach');
    await clean();
  });
}

test('copy failure permits manual installation after cleaning the stage', async t => {
  const { input, calls, clean } = await fixture(t, { full: true });
  await assert.rejects(stage(input), error => error.manualFallback && !error.invalidPackage);
  assert.equal(calls.at(-1)[1], 'detach');
  await clean();
});

test('macOS framework links remain internal after copying', { skip: process.platform === 'win32' }, async t => {
  const { input } = await fixture(t, { async populate(source) {
    const framework = path.join(source, 'Contents', 'Frameworks', 'Test.framework');
    await fs.mkdir(path.join(framework, 'Versions', 'A', 'Resources'), { recursive: true });
    await fs.symlink('A', path.join(framework, 'Versions', 'Current'));
    await fs.symlink('Versions/Current/Resources', path.join(framework, 'Resources'));
  } });
  const { stagedBundle } = await stage(input);
  const framework = path.join(stagedBundle, 'Contents', 'Frameworks', 'Test.framework');
  assert.equal(await fs.realpath(path.join(framework, 'Resources')), path.join(framework, 'Versions', 'A', 'Resources'));
});

test('macOS staging never copies an application with a link outside the bundle',
  { skip: process.platform === 'win32' }, async t => {
    const { input, calls, clean } = await fixture(t, { async populate(source) {
      await fs.mkdir(source);
      await fs.symlink('..', path.join(source, 'escape'));
    } });
    await assert.rejects(stage(input), { invalidPackage: true });
    assert.ok(!calls.some(args => args[0] === '/usr/bin/ditto'));
    await clean();
  });

// Exercises actual macOS DiskImages, ditto, plutil and codesign in a sandbox
// under the temporary directory. No installed app or existing disk is used.
test('macOS native staging from an isolated ad hoc application image', {
  skip: process.platform !== 'darwin' || process.env.SODUWORK_TEST_MACOS_DMG !== '1',
  timeout: 180000,
}, async t => {
  const run = promisify(execFile);
  const { root, input, clean } = await fixture(t);
  const { bundlePath, installer } = input;
  const payload = path.join(root, 'payload');
  const next = path.join(payload, path.basename(bundlePath));
  for (const [bundle, release] of [[bundlePath, '1.15.0'], [next, version]]) {
    await fs.mkdir(path.join(bundle, 'Contents', 'MacOS'), { recursive: true });
    await fs.copyFile('/usr/bin/true', path.join(bundle, 'Contents', 'MacOS', 'Fixture'));
    await fs.writeFile(path.join(bundle, 'Contents', 'Info.plist'), [
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>',
      '<key>CFBundlePackageType</key><string>APPL</string>',
      '<key>CFBundleExecutable</key><string>Fixture</string>',
      '<key>CFBundleIdentifier</key><string>' + identifier + '</string>',
      '<key>CFBundleShortVersionString</key><string>' + release + '</string>',
      '</dict></plist>',
    ].join('\n'));
    await run('/usr/bin/codesign', ['--force', '--sign', '-', bundle], { timeout: 20000 });
  }
  await run('/usr/bin/hdiutil', ['create', '-ov', '-format', 'UDZO', '-srcfolder', payload, installer],
    { timeout: 60000 });
  const sha256 = digest(await fs.readFile(installer));
  const { stageRoot, cdHash: actual } = await stage({ ...input, execute: undefined, sha256, arch: process.arch });
  assert.match(actual, /^[a-f0-9]{40}$/);
  await fs.rm(stageRoot, { recursive: true });
  await clean();
});
