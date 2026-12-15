'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLocalScheduleInstallation } = require('../main/local-schedule-installation');
const { current } = require('../main/distribution.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-windows-schedule-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const name = current().windowsExecutableName + '.exe';
  function write(file, data = '') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  }
  function open(executable, env = {}) {
    return createLocalScheduleInstallation({
      isPackaged: true, getVersion: () => '1.13.1', getPath: () => path.join(root, 'profile'),
    }, { executable, env, platform: 'win32' });
  }
  function stage(id) {
    const dir = path.join(root, '.soduwork-versions', id);
    write(path.join(dir, '.soduwork-release'), '1.13.1');
    return write(path.join(dir, name));
  }
  write(path.join(root, name));
  write(path.join(root, '.soduwork-install-id'), randomUUID() + '\ninherited');
  return { root, name, write, open, stage };
}

test('a Portable wrapper retains local schedules across fresh extractions', t => {
  const f = fixture(t);
  const image = f.write(path.join(f.root, 'SoduWork Portable.exe'));
  const env = { PORTABLE_EXECUTABLE_FILE: image, PORTABLE_EXECUTABLE_DIR: f.root, TEMP: f.root };
  const extracted = f.write(path.join(f.root, 'temp-a', 'app', f.name));
  const first = f.open(extracted, env);
  assert.equal(first.isCurrent(), true);
  fs.unlinkSync(extracted);
  assert.equal(first.isCurrent(), false);
  const nextExe = f.write(path.join(f.root, 'temp-b', 'app', f.name));
  const next = f.open(nextExe, env);
  assert.equal(next.isCurrent(), true);
  assert.equal(next.resetId, first.resetId);
  fs.renameSync(image, image + '.removed');
  assert.equal(next.isCurrent(), false);
  f.write(image);
  const replaced = f.open(nextExe, env);
  assert.ok(replaced.resetId);
  assert.equal(f.open(nextExe, env).resetId, replaced.resetId);
});

test('an unpacked client outside the extraction folder ignores inherited Portable metadata', t => {
  const f = fixture(t);
  const image = f.write(path.join(f.root, 'portable.exe'));
  const extracted = f.write(path.join(f.root, 'installation', f.name));
  const env = { PORTABLE_EXECUTABLE_FILE: image, PORTABLE_EXECUTABLE_DIR: f.root, TEMP: path.join(f.root, 'temp') };
  const installed = f.open(extracted, env);
  assert.equal(installed.isCurrent(), true);
  fs.unlinkSync(image);
  assert.equal(installed.isCurrent(), true);
});

test('only the selected Windows recovery payload can claim while the active stage is unavailable', t => {
  const f = fixture(t);
  const oldExe = f.stage('old');
  const active = path.join(f.root, '.soduwork-active');
  f.write(active, 'old');
  const original = f.open(oldExe);
  assert.equal(original.isCurrent(), true);
  f.write(path.join(f.root, '.soduwork-previous'), 'old');
  fs.unlinkSync(active);
  assert.equal(original.isCurrent(), false);
  const env = { SODUWORK_LAUNCHER_RECOVERY_PAYLOAD: oldExe };
  const recovery = f.open(oldExe, env);
  assert.equal(recovery.isCurrent(), true);
  assert.equal(f.open(oldExe).isCurrent(), false);
  f.write(active, 'new');
  assert.equal(recovery.isCurrent(), true);
  const incomplete = f.open(oldExe, env);
  assert.equal(incomplete.isCurrent(), true);
  const newExe = f.stage('new');
  assert.equal(incomplete.isCurrent(), false);
  assert.equal(recovery.isCurrent(), false);
  assert.equal(f.open(newExe).isCurrent(), true);
  assert.equal(original.isCurrent(), false);
  fs.unlinkSync(newExe);
  assert.equal(incomplete.isCurrent(), false);
  assert.equal(original.isCurrent(), false);
});

test('a native Exec failure authorizes its fallback until the failed immutable stage changes', t => {
  const f = fixture(t);
  const activeExe = f.stage('broken'), previous = f.stage('previous');
  f.write(path.join(f.root, '.soduwork-active'), 'broken');
  f.write(path.join(f.root, '.soduwork-previous'), 'previous');
  const env = {
    SODUWORK_LAUNCHER_RECOVERY_PAYLOAD: previous,
    SODUWORK_LAUNCHER_FAILED_ACTIVE: activeExe,
  };
  const recovered = f.open(previous, env);
  assert.equal(recovered.isCurrent(), true);
  assert.equal(f.open(previous, { ...env, SODUWORK_LAUNCHER_FAILED_ACTIVE: '' }).isCurrent(), false);
  assert.equal(f.open(f.stage('unselected'), env).isCurrent(), false);
  fs.renameSync(activeExe, activeExe + '.failed');
  f.write(activeExe);
  assert.equal(recovered.isCurrent(), false);
});
