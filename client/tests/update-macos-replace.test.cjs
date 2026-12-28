'use strict';

const { spawn, execFile } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const { setTimeout: wait } = require('node:timers/promises');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { prepare, acknowledge, readResult } = require('../main/update-macos-handoff.cjs');
const { createLocalScheduleInstallation } = require('../main/local-schedule-installation');
const { eligible } = require('../main/update-macos-replace.cjs');
const run = promisify(execFile);
const mac = { skip: process.platform !== 'darwin', timeout: 30000 };
const update = { currentVersion: '1.2.3', version: '1.2.4', arch: process.arch, sha256: 'f'.repeat(64) };
const name = "Fixture (QA) 'Mac'";
const exe = bundle => path.join(bundle, 'Contents', 'MacOS', name);
const tool = bundle => path.join(bundle, 'Contents', 'MacOS', 'soduwork-update-swap');

async function fixture(t) {
  const userData = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-swap-')));
  const root = path.join(userData, 'client-updates');
  const bundle = path.join(userData, name + '.app');
  const installer = path.join(root, 'fixture.dmg');
  const openLog = path.join(userData, 'opens');
  t.after(() => fs.rm(userData, { recursive: true, force: true }));
  await fs.mkdir(root);
  await fs.writeFile(installer, 'fixture');
  await fs.mkdir(path.dirname(exe(bundle)), { recursive: true });
  await run('/usr/bin/clang', [path.join(__dirname, '../scripts/macos-update-swap.c'), '-o', tool(bundle)]);
  await fs.copyFile('/usr/bin/true', exe(bundle));
  async function sign(stagedBundle) {
    await fs.writeFile(path.join(stagedBundle, 'Contents', 'Info.plist'), [
      '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.example.update</string>',
      '<key>CFBundleExecutable</key><string>' + name + '</string>',
      '<key>CFBundlePackageType</key><string>APPL</string></dict></plist>',
    ].join(''));
    await run('/usr/bin/codesign', ['-f', '--deep', '-s', '-', stagedBundle]);
  }
  await sign(bundle);
  const installation = version => createLocalScheduleInstallation({
    isPackaged: true, getVersion: () => version, getPath: () => userData,
  }, { executable: exe(bundle), platform: 'darwin' });
  const initial = installation(update.currentVersion);
  const originalId = (await fs.stat(bundle)).ino;
  const old = spawn('/bin/cat', [], { stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => old.stdin.end());
  let stagedBundle, stageRoot;
  async function stage() {
    stageRoot = await fs.mkdtemp(path.join(userData, '.soduwork-update-'));
    stagedBundle = path.join(stageRoot, path.basename(bundle));
    await fs.mkdir(path.dirname(exe(stagedBundle)), { recursive: true });
    await fs.copyFile('/usr/bin/true', exe(stagedBundle));
    await sign(stagedBundle);
    const { stderr } = await run('/usr/bin/codesign', ['-d', '--verbose=4', '--architecture', process.arch === 'arm64' ? 'arm64' : 'x86_64', stagedBundle]);
    return { stageRoot, stagedBundle, cdHash: /^CDHash=(\w+)$/m.exec(stderr)[1] };
  }
  // Keep real ps, awk, signature verification and renameatx_np. Substitute only
  // the launch boundary so a failing new app cannot affect other applications.
  async function start({ failOpen, hangOpen, stillRunning, recheck, launchTimeoutMs = 3000 } = {}) {
    let exited;
    const handoff = await prepare({ root, installer, bundlePath: bundle, targetBundlePath: bundle,
      update, pid: old.pid, stage, recheck, launchTimeoutMs, timeoutMs: 10000,
      spawnHelper(program, args, options) {
        if (stillRunning) {
          args[1] = `test_ps() {
            /bin/ps "$@" || return 1
            if [ -f "$OPEN_LOG" ]; then
              printf '99999 Tue Dec 8 09:10:11 2026 S %s/Contents/MacOS/Fixture\\n' "$bundle"
            fi
          }
          ` + args[1].replaceAll('/bin/ps', 'test_ps');
        }
        const launch = hangOpen ? 'if [ -f "$OPEN_LOG" ]; then return 0; fi; ' : '';
        const action = hangOpen ? 'exec /bin/sleep 60' : 'return ' + (failOpen ? 1 : 0);
        args[1] = 'test_open() { ' + launch + 'printf "%s\\n" "$1" >> "$OPEN_LOG"; ' + action +
          '; }\n' + args[1].replaceAll('/usr/bin/open', 'test_open');
        const child = spawn(program, args, { ...options, env: { ...process.env, OPEN_LOG: openLog } });
        exited = once(child, 'exit');
        return child;
      } });
    if (!handoff) return null;
    const id = path.basename(path.dirname(handoff.resultPath));
    return { ...handoff, id, stagedBundle, stageRoot,
      async result() {
        await exited;
        return (await readResult(root, id)).status;
      },
    };
  }
  return { userData, root, bundle, initial, installation, originalId, start, openLog, old };
}

test('macOS exchanges validated directories once, then retires the backup on startup receipt', mac, async t => {
  const f = await fixture(t);
  assert.equal(eligible(f.bundle, f.bundle), false, 'an arbitrary copy cannot opt into managed replacement');
  const h = await f.start();
  const nextId = (await fs.stat(h.stagedBundle)).ino;
  h.commit();
  await wait(300);
  assert.equal((await fs.stat(f.bundle)).ino, f.originalId, 'wait for the old process');
  f.old.stdin.end();
  for (let i = 0; i < 200 && !await fs.stat(f.openLog).catch(() => false); i++) await wait(25);
  assert.equal((await fs.stat(f.bundle)).ino, nextId);
  assert.equal((await fs.stat(h.stagedBundle)).ino, f.originalId);
  assert.equal(f.initial.isCurrent(), false);
  assert.equal(f.installation(update.version).resetId, null);
  await acknowledge(f.root, h.id);
  assert.equal(await h.result(), 'launched');
  await assert.rejects(fs.stat(h.stageRoot), { code: 'ENOENT' });
  assert.equal(await fs.readFile(f.openLog, 'utf8'), f.bundle + '\n');
});

for (const failOpen of [true, false]) {
  test('macOS restores the previous bundle on ' + (failOpen ? 'launch failure' : 'unconfirmed process exit'), mac, async t => {
    const f = await fixture(t);
    const h = await f.start({ failOpen, launchTimeoutMs: 250 });
    h.commit();
    f.old.stdin.end();
    assert.equal(await h.result(), 'rolled-back');
    assert.equal((await fs.stat(f.bundle)).ino, f.originalId);
    assert.equal((await fs.readFile(f.openLog, 'utf8')).split('\n')[1], f.bundle);
    await assert.rejects(fs.stat(h.stageRoot), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(f.root, 'macos-continuity.json')), { code: 'ENOENT' });
  });
}

test('a missing handoff directory is recreated for the waiting helper without following aliases', mac, async t => {
  const f = await fixture(t);
  const h = await f.start({ launchTimeoutMs: 8000 });
  h.commit();
  f.old.stdin.end();
  for (let i = 0; i < 200 && !await fs.stat(f.openLog).catch(() => false); i++) await wait(25);
  await fs.stat(f.openLog);
  const directory = path.join(f.root, h.id);
  await fs.rename(directory, directory + '.saved');
  await fs.symlink(directory + '.saved', directory);
  await assert.rejects(acknowledge(f.root, h.id, f.bundle), /Invalid macOS update acknowledgement/);
  await assert.rejects(acknowledge(f.root, '../' + h.id, f.bundle), /Invalid macOS update acknowledgement/);
  await assert.rejects(fs.stat(path.join(directory, 'launched')), { code: 'ENOENT' });
  await fs.unlink(directory);
  await acknowledge(f.root, h.id, f.bundle);
  assert.equal((await fs.stat(directory)).mode & 0o777, 0o700);
  assert.equal(await h.result(), 'launched');
  await assert.rejects(fs.stat(h.stageRoot), { code: 'ENOENT' });
});

test('a hung Launch Services command cannot strand the installation after quit', mac, async t => {
  const f = await fixture(t);
  const h = await f.start({ hangOpen: true, launchTimeoutMs: 250 });
  h.commit();
  f.old.stdin.end();
  assert.equal(await h.result(), 'rolled-back');
  assert.equal((await fs.stat(f.bundle)).ino, f.originalId);
  await assert.rejects(fs.stat(h.stageRoot), { code: 'ENOENT' });
});

test('macOS keeps the backup and never rolls back over an unconfirmed running app', mac, async t => {
  const f = await fixture(t);
  const h = await f.start({ stillRunning: true, launchTimeoutMs: 250 });
  const nextId = (await fs.stat(h.stagedBundle)).ino;
  h.commit();
  f.old.stdin.end();
  assert.equal(await h.result(), 'launch-unconfirmed');
  assert.equal((await fs.stat(f.bundle)).ino, nextId);
  assert.equal((await fs.stat(h.stagedBundle)).ino, f.originalId);
  assert.equal(await fs.readFile(f.openLog, 'utf8'), f.bundle + '\n');
  await acknowledge(f.root, h.id, f.bundle);
  assert.equal((await fs.stat(f.bundle)).ino, nextId);
  await assert.rejects(fs.stat(h.stageRoot), { code: 'ENOENT' });
});

test('a late launch receipt cannot delete an externally replaced backup', mac, async t => {
  const f = await fixture(t);
  const h = await f.start({ stillRunning: true, launchTimeoutMs: 250 });
  h.commit();
  f.old.stdin.end();
  assert.equal(await h.result(), 'launch-unconfirmed');
  await fs.rename(h.stagedBundle, h.stagedBundle + '.saved');
  await fs.mkdir(h.stagedBundle);
  await acknowledge(f.root, h.id, f.bundle);
  assert.ok((await fs.stat(h.stagedBundle)).isDirectory());
  assert.equal((await fs.stat(h.stagedBundle + '.saved')).ino, f.originalId);
});

test('macOS rejects staged code changed after validation and never swaps a new target', mac, async t => {
  const f = await fixture(t);
  const h = await f.start();
  await fs.appendFile(path.join(h.stagedBundle, 'Contents', 'Info.plist'), ' ');
  h.commit();
  f.old.stdin.end();
  assert.equal(await h.result(), 'invalid-package');
  assert.equal((await fs.stat(f.bundle)).ino, f.originalId);
  await assert.rejects(fs.stat(h.stageRoot), { code: 'ENOENT' });
});

test('an externally replaced installation is left alone', mac, async t => {
  const f = await fixture(t);
  const h = await f.start();
  await fs.rename(f.bundle, f.bundle + '.original');
  await fs.mkdir(f.bundle);
  const id = (await fs.stat(f.bundle)).ino;
  h.commit();
  f.old.stdin.end();
  assert.equal(await h.result(), 'target-changed');
  assert.equal((await fs.stat(f.bundle)).ino, id);
  await assert.rejects(fs.stat(f.openLog), { code: 'ENOENT' });
});

test('macOS discards the stage on a late workload or a revoked handoff', mac, async t => {
  const f = await fixture(t);
  await assert.rejects(f.start({ recheck: async () => { throw new Error('Hub offline'); } }), /Hub offline/);
  assert.deepEqual(await fs.readdir(f.root), ['fixture.dmg']);
  assert.equal(await f.start({ recheck: async () => false }), null);
  assert.ok(!(await fs.readdir(f.userData)).some(name => name.startsWith('.soduwork-update-')));
  const h = await f.start();
  h.cancel();
  f.old.stdin.end();
  assert.equal(await h.result(), 'cancelled');
  assert.equal((await fs.stat(f.bundle)).ino, f.originalId);
  await assert.rejects(fs.stat(f.openLog), { code: 'ENOENT' });
  await assert.rejects(fs.stat(h.stageRoot), { code: 'ENOENT' });
});
