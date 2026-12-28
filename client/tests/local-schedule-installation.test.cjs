'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLocalScheduleInstallation, macUpgradeIdentity } = require('../main/local-schedule-installation');
const distribution = require('../main/distribution.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-schedule-installation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const bundle = path.join(root, 'Applications', 'Fixture.app');
  const executable = path.join(bundle, 'Contents', 'MacOS', 'Fixture');
  function write(file, data = '') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  }
  function open(version = '1.13.1', options = {}) {
    return createLocalScheduleInstallation({
      isPackaged: true, getVersion: () => version, getPath: () => profile,
    }, { executable, platform: 'darwin', ...options });
  }
  function replaceBundle() {
    fs.renameSync(bundle, bundle + '-' + randomUUID());
    write(executable);
  }
  write(executable);
  return { root, profile, bundle, executable, write, open, replaceBundle };
}

test('initial migration and ordinary restarts preserve schedules, replacing the same version rotates once', t => {
  const f = fixture(t);
  const old = f.open();
  assert.equal(old.resetId, null);
  assert.equal(old.isCurrent(), true);
  assert.equal(f.open().resetId, null);
  f.replaceBundle();
  assert.equal(old.isCurrent(), false);
  const next = f.open();
  assert.match(next.resetId, /^[0-9a-f-]{36}$/);
  assert.equal(next.isCurrent(), true);
  assert.equal(f.open().resetId, next.resetId);
  f.replaceBundle();
  assert.notEqual(f.open().resetId, next.resetId);
});

test('observing a missing install records its removal even across a later version change', t => {
  const f = fixture(t);
  const old = f.open();
  fs.renameSync(f.bundle, f.bundle + '-removed');
  assert.equal(old.isCurrent(), false);
  f.write(f.executable);
  const next = f.open('1.13.2');
  assert.ok(next.resetId);
  assert.equal(next.isCurrent(), true);
  assert.equal(old.isCurrent(), false);
  assert.equal(f.open('1.13.2').resetId, next.resetId);
});

test('macOS Finder replacements rotate the last reset ID even after opening an update package', t => {
  const f = fixture(t);
  f.open();
  f.replaceBundle();
  const old = f.open();
  assert.ok(old.resetId);
  fs.renameSync(f.bundle, f.bundle + '-upgrading');
  assert.equal(old.isCurrent(), false);
  f.write(f.executable);
  f.write(path.join(f.profile, 'client-updates', 'pending.json'), JSON.stringify({
    schema: 1, attemptId: 'fixture', targetVersion: '1.13.2',
  }));
  const next = f.open('1.13.2');
  assert.ok(next.resetId);
  assert.notEqual(next.resetId, old.resetId);
  f.replaceBundle();
  assert.equal(next.isCurrent(), false);
  const unconfirmed = f.open('1.13.3');
  assert.ok(unconfirmed.resetId);
  assert.notEqual(unconfirmed.resetId, old.resetId);
});

function stageMacUpdate(f) {
  const staged = path.join(f.root, 'staged', 'Fixture.app');
  f.write(path.join(staged, 'Contents', 'MacOS', 'Fixture'));
  const receipt = macUpgradeIdentity(f.bundle, staged, '1.13.1', '1.13.2', f.profile);
  assert.ok(receipt);
  const file = path.join(f.profile, 'client-updates', 'macos-continuity.json');
  function swap() {
    fs.renameSync(f.bundle, f.bundle + '-old');
    fs.renameSync(staged, f.bundle);
    f.write(file, JSON.stringify(receipt));
  }
  return { receipt, file, swap };
}

test('macOS managed replacement preserves the exact schedule reset and consumes its own receipt', t => {
  for (const registered of [false, true]) {
    const f = fixture(t);
    if (registered) f.write(path.join(f.profile, 'device-auth.json'));
    const old = f.open('1.13.1', { now: () => 1000 });
    assert.equal(Boolean(old.resetId), registered);
    const update = stageMacUpdate(f);
    update.swap();
    assert.equal(old.isCurrent(), false);
    // No pending.json is needed, even if the Hub already confirmed this update.
    const next = f.open('1.13.2', { now: () => 3000 });
    assert.equal(next.isCurrent(), true);
    assert.equal(next.resetId, old.resetId);
    assert.equal(next.resetAgeMs(), registered ? 2000 : undefined);
    assert.equal(fs.existsSync(update.file), false);
    assert.equal(f.open('1.13.2').resetId, old.resetId);
    f.write(update.file, JSON.stringify(update.receipt));
    f.replaceBundle();
    assert.notEqual(f.open('1.13.2').resetId, old.resetId);
  }
});

test('a macOS handoff cannot authorize another copy, version, location or profile state', t => {
  for (const mismatch of ['from', 'to', 'version', 'targetVersion', 'location', 'resetId', 'binary', 'removed', 'malformed']) {
    const f = fixture(t);
    const old = f.open();
    const update = stageMacUpdate(f);
    if (Object.hasOwn(update.receipt, mismatch)) update.receipt[mismatch] = randomUUID();
    if (mismatch === 'removed') {
      fs.renameSync(f.bundle, f.bundle + '-missing');
      assert.equal(old.isCurrent(), false);
      fs.renameSync(f.bundle + '-missing', f.bundle);
    }
    update.swap();
    if (mismatch === 'binary') {
      fs.renameSync(f.executable, f.executable + '-retired');
      f.write(f.executable);
    }
    if (mismatch === 'malformed') f.write(update.file, '{');
    const next = f.open('1.13.2');
    assert.equal(next.isCurrent(), true, mismatch);
    assert.ok(next.resetId, mismatch);
    assert.equal(fs.existsSync(update.file), false, mismatch);
  }
});

test('macOS managed upgrades require an observed source installation and a distinct, newer target', t => {
  const f = fixture(t);
  const issue = (candidate, target = '1.13.2') =>
    macUpgradeIdentity(f.bundle, candidate, '1.13.1', target, f.profile);
  const candidate = path.join(f.root, 'other', 'Fixture.app');
  f.write(path.join(candidate, 'Contents', 'MacOS', 'Fixture'));
  assert.equal(issue(candidate), null);
  f.open();
  assert.equal(issue(f.bundle), null);
  assert.equal(issue(candidate, '1.13.1'), null);
  assert.equal(issue(candidate, '1.12.0'), null);
  assert.ok(issue(candidate));
  f.replaceBundle();
  assert.equal(issue(candidate), null);
});

test('a linked macOS replacement receipt cannot preserve schedules or remove its target',
  { skip: process.platform === 'win32' }, t => {
    const f = fixture(t);
    f.open();
    const update = stageMacUpdate(f);
    update.swap();
    const elsewhere = path.join(f.root, 'unrelated.json');
    fs.renameSync(update.file, elsewhere);
    fs.symlinkSync(elsewhere, update.file);
    assert.ok(f.open('1.13.2').resetId);
    assert.deepEqual(JSON.parse(fs.readFileSync(elsewhere, 'utf8')), update.receipt);
  });

test('a busy source profile stops macOS staging until its schedule identity can be read', t => {
  const f = fixture(t);
  f.write(path.join(f.profile, 'device-auth.json'));
  const old = f.open();
  assert.ok(old.resetId);
  const state = path.join(f.profile, 'local-schedule-installation.json');
  const read = fs.readFileSync;
  let busy = true;
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (busy && file === state) throw Object.assign(new Error('Busy fixture'), { code: 'EBUSY' });
    return read.call(this, file, ...args);
  });
  assert.throws(() => stageMacUpdate(f), { code: 'EBUSY' });
  assert.equal(old.isCurrent(), true);
  busy = false;
  const update = stageMacUpdate(f);
  update.swap();
  assert.equal(f.open('1.13.2').resetId, old.resetId);
});

test('a busy schedule profile retries a completed macOS replacement without losing its receipt', t => {
  const f = fixture(t);
  f.open();
  const update = stageMacUpdate(f);
  update.swap();
  const state = path.join(f.profile, 'local-schedule-installation.json');
  const rename = fs.renameSync;
  let busy = true;
  t.mock.method(fs, 'renameSync', function (from, to) {
    if (busy && to === state) throw Object.assign(new Error('Busy fixture'), { code: 'EBUSY' });
    return rename.call(this, from, to);
  });
  const next = f.open('1.13.2');
  assert.equal(next.isCurrent(), false);
  assert.equal(fs.existsSync(update.file), true);
  busy = false;
  assert.equal(next.isCurrent(), true);
  assert.equal(next.resetId, null);
  assert.equal(fs.existsSync(update.file), false);
});

test('launching from Trash or App Translocation cannot claim or replace the installed profile identity', t => {
  const f = fixture(t);
  const expected = f.open();
  for (const temp of ['.Trash', '.Trashes', 'AppTranslocation']) {
    const executable = path.join(f.root, temp, 'Fixture.app', 'Contents', 'MacOS', 'Fixture');
    f.write(executable);
    assert.equal(f.open(undefined, { executable }).isCurrent(), false);
  }
  assert.equal(f.open().resetId, expected.resetId);
  assert.equal(expected.isCurrent(), true);
});

test('an unverified or unreadable installation blocks claims without altering profile data', t => {
  const f = fixture(t);
  const sentinel = path.join(f.profile, 'sentinel');
  f.write(sentinel, 'keep');
  for (const invalid of ['{malformed', 'null', '{}']) {
    f.write(path.join(f.profile, 'local-schedule-installation.json'), invalid);
    assert.equal(f.open().isCurrent(), false);
  }
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
});

test('source mode never reads or mutates the installed profile', () => {
  const source = createLocalScheduleInstallation({
    isPackaged: false, getPath() { throw new Error('Unexpected profile access'); },
  });
  assert.equal(source.resetId, null);
  assert.equal(source.isCurrent(), true);
});

test('Windows immutable payload upgrades retain the installer ID, explicit reinstallation invalidates it', t => {
  const f = fixture(t);
  const name = distribution.current().windowsExecutableName + '.exe';
  const active = path.join(f.root, '.soduwork-active');
  const marker = path.join(f.root, '.soduwork-install-id');
  f.write(path.join(f.root, name));
  const stage = (nameOfStage, version) => {
    const executable = path.join(f.root, '.soduwork-versions', nameOfStage, name);
    f.write(executable);
    f.write(path.join(path.dirname(executable), '.soduwork-release'), version);
    f.write(active, nameOfStage);
    return f.open(version, { executable, platform: 'win32' });
  };
  f.write(marker, '{' + randomUUID().toUpperCase() + '}\ninherited');
  const old = stage('ns001.tmp', '1.13.1');
  assert.equal(old.isCurrent(), true);
  assert.equal(old.resetId, null);
  const update = stage('ns002.tmp', '1.13.2');
  assert.equal(update.resetId, null);
  assert.equal(update.isCurrent(), true);
  assert.equal(old.isCurrent(), false);
  fs.unlinkSync(marker);
  assert.equal(update.isCurrent(), false);
  assert.equal(stage('ns002.tmp', '1.13.2').isCurrent(), false);
  f.write(marker, '{' + randomUUID() + '}\nfresh');
  const reinstall = stage('ns003.tmp', '1.13.3');
  assert.ok(reinstall.resetId);
  assert.equal(reinstall.isCurrent(), true);
  assert.equal(stage('ns004.tmp', '1.13.4').resetId, reinstall.resetId);
});

test('a Linux executable replaced under the same path cannot continue claiming from the old process', t => {
  const f = fixture(t);
  const old = f.open(undefined, { platform: 'linux' });
  assert.equal(old.isCurrent(), true);
  fs.renameSync(f.executable, f.executable + '-old');
  f.write(f.executable);
  assert.equal(old.isCurrent(), false);
  assert.ok(f.open(undefined, { platform: 'linux' }).resetId);
});

test('an unchanged Linux AppImage retains its installation across separate runtime mounts', t => {
  const f = fixture(t);
  const image = path.join(f.root, 'Fixture.AppImage');
  f.write(image, 'runtime image');
  function mount(name, version = '1.13.1') {
    const mountPath = path.join(f.root, name);
    const executable = path.join(mountPath, 'Fixture');
    f.write(executable);
    return f.open(version, { executable, platform: 'linux', env: { APPDIR: mountPath, APPIMAGE: image } });
  }
  const first = mount('mount-first');
  assert.equal(first.isCurrent(), true);
  assert.equal(first.resetId, null);
  fs.unlinkSync(path.join(f.root, 'mount-first', 'Fixture'));
  assert.equal(first.isCurrent(), false);
  const second = mount('mount-next');
  assert.equal(second.resetId, null);
  assert.equal(second.isCurrent(), true);
  fs.renameSync(image, image + '-removed');
  f.write(image, 'new install');
  assert.equal(second.isCurrent(), false);
  const replaced = mount('mount-reinstalled');
  assert.ok(replaced.resetId);
  assert.equal(mount('mount-restart').resetId, replaced.resetId);
});

test('first macOS launch with a retained registered profile pauses legacy schedules', t => {
  for (const target of ['', '1.13.0', '1.13.1']) {
    const f = fixture(t);
    f.write(path.join(f.profile, 'device-auth.json'), 'synthetic credential sentinel');
    if (target) f.write(path.join(f.profile, 'client-updates', 'pending.json'), JSON.stringify({
      schema: 1, attemptId: 'fixture', targetVersion: target,
    }));
    const guard = f.open();
    assert.equal(guard.isCurrent(), true);
    assert.ok(guard.resetId);
    assert.equal(f.open().resetId, guard.resetId);
    assert.equal(fs.readFileSync(path.join(f.profile, 'device-auth.json'), 'utf8'), 'synthetic credential sentinel');
  }
});

test('legacy Windows upgrade preserves local schedules and a fresh replacement of a registered profile resets them once', t => {
  for (const [origin, registered, expectReset] of [
    ['inherited', true, false], ['fresh', true, true], ['fresh', false, false],
  ]) {
    const f = fixture(t);
    const name = distribution.current().windowsExecutableName + '.exe';
    const executable = path.join(f.root, '.soduwork-versions', 'ns001.tmp', name);
    f.write(executable);
    f.write(path.join(path.dirname(executable), '.soduwork-release'), '1.13.1');
    f.write(path.join(f.root, name));
    f.write(path.join(f.root, '.soduwork-active'), 'ns001.tmp');
    f.write(path.join(f.root, '.soduwork-install-id'), '{' + randomUUID() + '}\n' + origin);
    if (registered) f.write(path.join(f.profile, 'device-auth.json'), 'synthetic credential sentinel');
    const open = () => f.open(undefined, { executable, platform: 'win32' });
    const guard = open();
    assert.equal(guard.isCurrent(), true);
    assert.equal(Boolean(guard.resetId), expectReset);
    assert.equal(open().resetId, guard.resetId);
  }
});

test('an abandoned manual macOS update cannot authorize a later reinstall of its target', t => {
  for (const observed of [false, true]) {
    const f = fixture(t);
    const old = f.open();
    f.write(path.join(f.profile, 'client-updates', 'pending.json'), JSON.stringify({
      schema: 1, attemptId: randomUUID(), targetVersion: '1.13.2', createdAt: new Date().toISOString(),
    }));
    fs.renameSync(f.bundle, f.bundle + '-trashed');
    if (observed) assert.equal(old.isCurrent(), false);
    f.write(f.executable);
    const newInstallation = f.open('1.13.2');
    assert.equal(newInstallation.isCurrent(), true);
    assert.ok(newInstallation.resetId);
    assert.equal(f.open('1.13.2').resetId, newInstallation.resetId);
  }
});

test('an installation retries transient profile access and binds a delayed reset to its first detection', t => {
  const f = fixture(t);
  f.open();
  f.replaceBundle();
  const stateFile = path.join(f.profile, 'local-schedule-installation.json');
  const originalRead = fs.readFileSync;
  let busy = true;
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (file === stateFile && busy) throw Object.assign(new Error('Busy fixture'), { code: 'EBUSY' });
    return originalRead.call(this, file, ...args);
  });
  let time = 1_700_000_000_000;
  const now = () => time;
  const guard = f.open(undefined, { now });
  assert.equal(guard.isCurrent(), false);
  const detected = time;
  time += 60_000;
  busy = false;
  assert.equal(guard.isCurrent(), true);
  assert.ok(guard.resetId);
  assert.equal(guard.resetAgeMs(), time - detected);
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.resetId, guard.resetId);
  assert.equal(state.resetDetectedAt, detected);
  time += 48 * 60 * 60 * 1000;
  assert.equal(f.open(undefined, { now }).resetAgeMs(), time - detected);
  time = detected - 1;
  assert.equal(guard.resetAgeMs(), undefined);
});

test('a process cannot adopt a replacement that appeared while its profile was locked', t => {
  const f = fixture(t);
  f.open();
  const stateFile = path.join(f.profile, 'local-schedule-installation.json');
  const before = fs.readFileSync(stateFile, 'utf8');
  const originalRead = fs.readFileSync;
  let locked = true;
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (file === stateFile && locked) throw Object.assign(new Error('Locked fixture'), { code: 'EACCES' });
    return originalRead.call(this, file, ...args);
  });
  const blocked = f.open();
  f.replaceBundle();
  locked = false;
  assert.equal(blocked.isCurrent(), false);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), before);
  assert.ok(f.open().resetId);
});

test('a locked bundle cannot make an old process adopt a new binary at its original path', t => {
  const f = fixture(t);
  f.open();
  const stat = fs.statSync;
  let locked = true;
  t.mock.method(fs, 'statSync', function (file, ...args) {
    if (file === f.bundle && locked) throw Object.assign(new Error('Locked bundle fixture'), { code: 'EACCES' });
    return stat.call(this, file, ...args);
  });
  const blocked = f.open();
  assert.equal(blocked.isCurrent(), false);
  f.replaceBundle();
  locked = false;
  assert.equal(blocked.isCurrent(), false);
  assert.ok(f.open().resetId);
});

test('a pre-existing reset without a detection time stays compatible across restarts', t => {
  const f = fixture(t);
  f.open();
  f.replaceBundle();
  const resetId = f.open().resetId;
  const file = path.join(f.profile, 'local-schedule-installation.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete state.resetDetectedAt;
  f.write(file, JSON.stringify(state));
  const reopened = f.open();
  assert.equal(reopened.isCurrent(), true);
  assert.equal(reopened.resetId, resetId);
  assert.equal(reopened.resetAgeMs(), undefined);
  assert.equal(JSON.parse(fs.readFileSync(file)).resetDetectedAt, undefined);
});

test('a bundle replaced after the first executable stat cannot publish a replacement identity', t => {
  const f = fixture(t);
  const state = path.join(f.profile, 'local-schedule-installation.json');
  const stat = fs.statSync;
  let armed = true;
  t.mock.method(fs, 'statSync', function (file, ...args) {
    const result = stat.call(this, file, ...args);
    if (armed && file === f.executable) {
      armed = false;
      f.replaceBundle();
    }
    return result;
  });
  const old = f.open();
  assert.equal(fs.existsSync(state), false);
  assert.equal(old.isCurrent(), false);
  assert.equal(fs.existsSync(state), false);
  assert.equal(f.open().isCurrent(), true);
});

test('failure to identify the executable at launch cannot bind later work to another installation', t => {
  const f = fixture(t);
  const state = path.join(f.profile, 'local-schedule-installation.json');
  const stat = fs.statSync;
  let locked = true;
  t.mock.method(fs, 'statSync', function (file, ...args) {
    if (locked && file === f.executable) throw Object.assign(new Error('Locked original executable'), { code: 'EACCES' });
    return stat.call(this, file, ...args);
  });
  const old = f.open();
  f.replaceBundle();
  locked = false;
  assert.equal(old.isCurrent(), false);
  assert.equal(fs.existsSync(state), false);
  assert.equal(f.open().isCurrent(), true);
});

test('a bundle replaced during profile access cannot publish an obsolete version or reset', t => {
  const f = fixture(t);
  f.open();
  const state = path.join(f.profile, 'local-schedule-installation.json');
  const before = fs.readFileSync(state, 'utf8');
  const read = fs.readFileSync;
  let armed = true;
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    const data = read.call(this, file, ...args);
    if (armed && file === state) {
      armed = false;
      f.replaceBundle();
    }
    return data;
  });
  const old = f.open('1.13.2');
  assert.equal(fs.readFileSync(state, 'utf8'), before);
  assert.equal(old.isCurrent(), false);
  assert.ok(f.open('1.13.2').resetId);
});
