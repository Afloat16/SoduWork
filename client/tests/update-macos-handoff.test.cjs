'use strict';

const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { prepare, readResult: readHandoffResult, cancelPending } = require('../main/update-macos-handoff.cjs');

const shell = process.platform === 'win32'
  ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'sh.exe') : '/bin/sh';
const skip = !existsSync(shell) && 'POSIX shell unavailable';
const OLD_PID = 2345;
const STARTED = 'Tue Dec  8 09:10:11 2026';
const REUSED = 'Tue Dec  8 09:11:11 2026';
const FIXTURE_TIMEOUT_MS = 15000;

function shellPath(file) {
  return process.platform === 'win32' ? file.replaceAll('\\', '/') : file;
}

async function fixture(t, { openFails = false, timeoutMs = 8000 } = {}) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-mac-handoff-')));
  // Windows can hold the detached shell's working directory until its final
  // marker cleanup completes, even after the result is visible.
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const root = path.join(directory, 'update cache');
  const bundlePath = path.join(directory, "SoduWork (qa) 'test'.app");
  const targetBundlePath = path.join(directory, 'SoduWork.app');
  const installer = path.join(root, "SoduWork update 'test'.dmg");
  const samplesDirectory = path.join(directory, 'process-samples');
  const openedFile = path.join(directory, 'opened');
  const launchBundle = shellPath(bundlePath).replace('(qa)', '(reported by ps)');
  const appCommand = launchBundle + '/Contents/MacOS/SoduWork';
  const appHelper = shellPath(bundlePath) + '/Contents/Frameworks/Helper.app/Contents/MacOS/Helper';
  const aliasRunner = launchBundle + '/Contents/Resources/runner/soduwork-runner';
  const old = `${OLD_PID} ${STARTED} S ${appCommand}`;
  const helper = `2346 ${STARTED} S ${appHelper}`;
  const runner = `2347 ${STARTED} S ${aliasRunner}`;
  const target = `2348 ${STARTED} S ${shellPath(targetBundlePath)}/Contents/MacOS/SoduWork`;

  await fs.mkdir(root);
  await fs.mkdir(bundlePath);
  await fs.mkdir(samplesDirectory);
  await fs.writeFile(installer, 'dmg fixture');
  let snapshotId = 0;

  async function setProcesses(...rows) {
    const sample = path.join(samplesDirectory, String(++snapshotId).padStart(6, '0'));
    const temporary = sample + '.tmp';
    await fs.writeFile(temporary, rows.join('\n') + '\n');
    // Publish a new file without replacing a snapshot a Windows shell may still hold open.
    await fs.rename(temporary, sample + '.ready');
    return sample + '.checked';
  }

  function spawnHelper(_program, args, options) {
    // Replace only the system boundaries. The production helper controls the
    // process matching, authorization, deadline and result receipt.
    let helperSource = args[1]
      .replace('/bin/ps -Aww -o pid= -o lstart= -o stat= -o comm=', 'test_ps')
      .replaceAll('/usr/bin/open', 'test_open');
    // Some Git for Windows installations omit mv. Still publish the actual
    // receipt with a same-directory rename, without changing the macOS helper.
    if (process.platform === 'win32' && !existsSync(path.resolve(shell, '../../usr/bin/mv.exe'))) {
      helperSource = helperSource.replaceAll('/bin/mv -f',
        `"$HANDOFF_TEST_NODE" -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])'`);
    }
    const fakeCommands = `
test_ps() {
  # With LC_ALL=C, the zero-padded file names sort by publication order.
  for latest in "$HANDOFF_TEST_SAMPLES"/*.ready; do :; done
  /bin/cat "$latest" || return 1
  sample=\${latest%.ready}
  if [ -f "$sample.seen" ]; then
    : > "$sample.checked"
  else
    : > "$sample.seen"
  fi
}

test_open() {
  printf '%s\\n' "$#" "$@" >> "$HANDOFF_TEST_OPENED"
  [ "$HANDOFF_TEST_FAIL_OPEN" = no ] || [ "$1" = -R ]
}
`;
    const [option, , label, state, pid, bundle, launchBundle, packageFile, checks, targetReal, targetLaunch] = args;
    return spawn(shell, [option, fakeCommands + helperSource, label, shellPath(state), pid,
      shellPath(bundle), shellPath(launchBundle), shellPath(packageFile), checks,
      shellPath(targetReal), shellPath(targetLaunch)], {
      ...options,
      env: { ...process.env, HANDOFF_TEST_NODE: shellPath(process.execPath), HANDOFF_TEST_SAMPLES: shellPath(samplesDirectory),
        HANDOFF_TEST_OPENED: shellPath(openedFile), HANDOFF_TEST_FAIL_OPEN: openFails ? 'yes' : 'no' },
    });
  }

  await setProcesses(old, helper, runner);
  const handoff = await prepare({ installer, bundlePath, targetBundlePath, root, pid: OLD_PID, timeoutMs,
    readyTimeoutMs: FIXTURE_TIMEOUT_MS, spawnHelper });
  return { handoff, setProcesses, installer, old, helper, runner, target, openedFile, bundlePath, root, directory };
}

async function readResult(handoff) {
  const deadline = performance.now() + FIXTURE_TIMEOUT_MS;
  while (performance.now() < deadline) {
    try { return JSON.parse(await fs.readFile(handoff.resultPath, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await delay(50);
  }
  assert.fail('The macOS helper did not write a result');
}

async function assertSuppressed(handoff, sample, openedFile, blocker) {
  // A second read of the same snapshot proves the preceding wait iteration
  // checked that blocker and continued polling without opening the installer.
  const deadline = performance.now() + FIXTURE_TIMEOUT_MS;
  while (!existsSync(sample) && !existsSync(openedFile) && !existsSync(handoff.resultPath) &&
      performance.now() < deadline) {
    await delay(50);
  }
  assert.equal(existsSync(openedFile), false, `${blocker} did not prevent an installer open`);
  assert.equal(existsSync(handoff.resultPath), false, `${blocker} did not keep the helper waiting`);
  assert.equal(existsSync(sample), true, `The helper did not finish checking ${blocker}`);
}

test('macOS DMG opens once after the original instance and bundled helpers exit', { skip }, async t => {
  const { handoff, setProcesses, installer, old, helper, runner, target, openedFile, bundlePath } = await fixture(t);
  handoff.commit();
  handoff.commit();
  await assertSuppressed(handoff, await setProcesses(old), openedFile, 'the original instance');
  await assertSuppressed(handoff, await setProcesses(helper), openedFile, 'the Electron helper');
  await assertSuppressed(handoff, await setProcesses(runner), openedFile, 'the Runner at the observed bundle path');
  await assertSuppressed(handoff, await setProcesses(target), openedFile, 'the target bundle instance');

  // PID reuse and a similarly named app outside the target bundle must not
  // keep the update waiting.
  await setProcesses(`${OLD_PID} ${REUSED} S /usr/bin/other`,
    `2347 ${STARTED} S ${shellPath(bundlePath)}-copy/Contents/MacOS/SoduWork`);
  assert.deepEqual(await readResult(handoff), { status: 'opened', revealed: false });
  assert.equal(await fs.readFile(openedFile, 'utf8'), `1\n${shellPath(installer)}\n`);
});

test('macOS helper treats loss of the old instance without exit authorization as cancellation', { skip }, async t => {
  const { handoff, setProcesses, openedFile } = await fixture(t);
  await setProcesses();
  assert.deepEqual(await readResult(handoff), { status: 'cancelled', revealed: false });
  assert.equal(existsSync(openedFile), false);
});

test('macOS handoff cancellation is idempotent and revokes earlier authorization', { skip }, async t => {
  const { handoff, openedFile } = await fixture(t);
  handoff.commit();
  handoff.cancel();
  handoff.cancel();
  assert.throws(handoff.commit, /no longer waiting/);
  assert.deepEqual(await readResult(handoff), { status: 'cancelled', revealed: false });
  assert.equal(existsSync(openedFile), false);
});

test('reopening the old app cancels a pending macOS handoff by its receipt ID', { skip }, async t => {
  const { handoff, openedFile, root, directory } = await fixture(t);
  const handoffId = path.basename(path.dirname(handoff.resultPath));
  const symlinkId = 'macos-handoff-ABC123';
  await fs.symlink(directory, path.join(root, symlinkId), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await readHandoffResult(root, symlinkId), null);
  assert.equal(await readHandoffResult(root, handoffId), null);
  assert.equal(await cancelPending(root, symlinkId), false);
  assert.equal(await cancelPending(root, '../' + handoffId), false);
  assert.equal(existsSync(path.join(directory, 'cancel')), false);

  handoff.commit();
  assert.equal(await cancelPending(root, handoffId), true);
  const receipt = { status: 'cancelled', revealed: false };
  assert.deepEqual(await readResult(handoff), receipt);
  assert.deepEqual(await readHandoffResult(root, handoffId), receipt);
  assert.equal(await cancelPending(root, handoffId), false);
  assert.equal(existsSync(openedFile), false);
});

test('macOS helper records an open failure and reveals the cached DMG', { skip }, async t => {
  const { handoff, setProcesses, installer, openedFile } = await fixture(t, { openFails: true });
  handoff.commit();
  await setProcesses();
  assert.deepEqual(await readResult(handoff), { status: 'open-failed', revealed: true });
  const packageFile = shellPath(installer);
  assert.equal(await fs.readFile(openedFile, 'utf8'), `1\n${packageFile}\n2\n-R\n${packageFile}\n`);
});

test('macOS helper stops waiting when the process does not exit', { skip }, async t => {
  const { handoff, openedFile } = await fixture(t, { timeoutMs: 1000 });
  handoff.commit();
  assert.deepEqual(await readResult(handoff), { status: 'timed-out', revealed: false });
  assert.equal(existsSync(openedFile), false);
});
