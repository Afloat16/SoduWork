'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const replacement = require('./update-macos-replace.cjs');

const POLL_MS = 250;
const READY_TIMEOUT_MS = 5000;
const EXIT_TIMEOUT_MS = 60000;
const HANDOFF_ID = /^macos-handoff-[a-zA-Z0-9]{6}$/;
const RESULT_STATUSES = new Set(['opened', 'open-failed', 'timed-out', 'cancelled', 'process-check-failed',
  'launched', 'rolled-back', 'rollback-failed', 'replace-failed', 'target-changed', 'invalid-package', 'launch-unconfirmed']);

// Only the shell, system tools and the bundled swap tool run after Electron exits. Paths are passed
// as arguments so neither the shell nor awk interprets path characters as code.
const HELPER = String.raw`
umask 077
export LC_ALL=C
state_dir=$1
old_pid=$2
bundle=$3
launch_bundle=$4
installer=$5
checks_left=$6
target_bundle=$7
target_launch_bundle=$8

${replacement.script}

finish() {
  if printf '{"status":"%s","revealed":%s}\n' "$1" "$2" > "$state_dir/result.tmp" &&
    /bin/mv -f "$state_dir/result.tmp" "$state_dir/result.json"; then
    /bin/rm -f "$state_dir/ready" "$state_dir/commit" "$state_dir/cancel"
  fi
  # A launch can be acknowledged between the final process check and
  # publication of the timeout result. Either party can claim cleanup.
  if [ "$1" = launch-unconfirmed ] && [ -f "$state_dir/launched" ] &&
    /bin/mkdir "$state_dir/cleanup"; then
    discard_id=$original_id
  fi
  cleanup_stage
  case "$3" in
    relaunch) launch_bundle_app || /usr/bin/open -R "$installer" ;;
    reveal) /usr/bin/open -R "$installer" ;;
  esac
  exit 0
}

processes() {
  rows=$(/bin/ps -Aww -o pid= -o lstart= -o stat= -o comm=) || return 1
  printf '%s\n' "$rows" | HANDOFF_BUNDLE="$bundle" HANDOFF_LAUNCH_BUNDLE="$launch_bundle" \
    HANDOFF_OBSERVED_BUNDLE="$observed_bundle" HANDOFF_TARGET_BUNDLE="$target_bundle" \
    HANDOFF_TARGET_LAUNCH_BUNDLE="$target_launch_bundle" /usr/bin/awk -v old_pid="$old_pid" -v mode="$1" '
      BEGIN {
        bundles[1] = ENVIRON["HANDOFF_BUNDLE"]
        bundles[2] = ENVIRON["HANDOFF_LAUNCH_BUNDLE"]
        bundles[3] = ENVIRON["HANDOFF_OBSERVED_BUNDLE"]
        bundles[4] = ENVIRON["HANDOFF_TARGET_BUNDLE"]
        bundles[5] = ENVIRON["HANDOFF_TARGET_LAUNCH_BUNDLE"]
      }
      NF >= 8 && $7 !~ /^Z/ {
        command = $0
        for (field = 1; field <= 7; field++) sub(/^[[:space:]]*[^[:space:]]+/, "", command)
        sub(/^[[:space:]]+/, "", command)
        if ($1 == old_pid) {
          started = $2 " " $3 " " $4 " " $5 " " $6
          if (match(command, /\/Contents\/MacOS\/[^\/]+$/)) observed = substr(command, 1, RSTART - 1)
        }
        for (entry in bundles) {
          if (bundles[entry] != "" && index(command, bundles[entry] "/") == 1) busy = "yes"
        }
      }
      END {
        if (mode == "learn") printf "%s\n%s\n", started, observed
        else printf "%s|%s\n", started, busy
      }
    '
}

initial=$(processes learn) || finish process-check-failed false
old_start=$(printf '%s\n' "$initial" | /usr/bin/sed -n '1p')
# Compare the path printed for the old process too, since ps can escape
# characters in argv[0] and Launch Services can use a different path spelling.
observed_bundle=$(printf '%s\n' "$initial" | /usr/bin/sed -n '2p')
[ -n "$old_start" ] || finish process-check-failed false
: > "$state_dir/ready" || exit 1

while [ "$checks_left" -gt 0 ]; do
  [ ! -f "$state_dir/cancel" ] || finish cancelled false
  current=$(processes) || finish process-check-failed false
  case "$current" in
    "$old_start|"*) ;;
    *)
      [ -f "$state_dir/commit" ] || finish cancelled false
      case "$current" in
        *'|yes') ;;
        *)
          [ ! -f "$state_dir/cancel" ] || finish cancelled false
          if [ -n "$stage_root" ]; then start_update; fi
          if [ -f "$installer" ] && /usr/bin/open "$installer"; then
            finish opened false
          fi
          if [ -f "$installer" ] && /usr/bin/open -R "$installer"; then
            finish open-failed true
          fi
          finish open-failed false
          ;;
      esac
      ;;
  esac
  checks_left=$((checks_left - 1))
  /bin/sleep 0.25
done
finish timed-out false
`;

function inside(directory, file) {
  const relative = path.relative(directory, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function handoffDirectory(root, handoffId, { create = false } = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root) ||
      typeof handoffId !== 'string' || !HANDOFF_ID.test(handoffId)) return null;
  try {
    const directory = path.join(await fsp.realpath(root), handoffId);
    if (create) {
      // The helper polls an absolute path. Restore a missing private directory
      // there so a cache cleanup cannot silently skip launch acknowledgement.
      try { await fsp.mkdir(directory, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const stat = await fsp.lstat(directory);
    if (create && process.getuid && stat.uid !== process.getuid()) return null;
    return stat.isDirectory() && await fsp.realpath(directory) === directory ? directory : null;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function readResult(root, handoffId) {
  const directory = await handoffDirectory(root, handoffId);
  if (!directory) return null;
  try {
    const file = path.join(directory, 'result.json');
    const stat = await fsp.lstat(file);
    if (!stat.isFile() || stat.size > 256) return null;
    const result = JSON.parse(await fsp.readFile(file, 'utf8'));
    return RESULT_STATUSES.has(result?.status) && typeof result.revealed === 'boolean'
      ? { status: result.status, revealed: result.revealed } : null;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function cancelPending(root, handoffId) {
  const directory = await handoffDirectory(root, handoffId);
  if (!directory || fs.existsSync(path.join(directory, 'result.json'))) return false;
  try {
    await fsp.writeFile(path.join(directory, 'cancel'), '', { mode: 0o600, flag: 'wx' });
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return true;
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

// Only the target app may acknowledge a launch. The caller has verified its
// version and installation path. A Hub outage must not trigger a rollback.
async function acknowledge(root, handoffId, bundle) {
  const directory = await handoffDirectory(root, handoffId, { create: true });
  if (!directory) throw new Error('Invalid macOS update acknowledgement directory');
  const marker = path.join(directory, 'launched');
  try { await fsp.writeFile(marker, '', { mode: 0o600, flag: 'wx' }); }
  catch (error) {
    if (error.code !== 'EEXIST' || !(await fsp.lstat(marker)).isFile()) throw error;
  }
  // Cleanup failure must never undo successful local acknowledgement.
  try {
    if (bundle && (await readResult(root, handoffId))?.status === 'launch-unconfirmed') {
      await replacement.retireBackup(directory, bundle);
    }
  } catch { /* Keep a backup whose identity or ownership cannot be verified. */ }
}

async function prepare({ installer, bundlePath, targetBundlePath, root, pid = process.pid, timeoutMs = EXIT_TIMEOUT_MS,
  readyTimeoutMs = READY_TIMEOUT_MS, spawnHelper = spawn, update, recheck, launchTimeoutMs = 60000,
  stage = options => require('./update-macos-stage.cjs').stage(options) }) {
  if (![installer, bundlePath, root].every(value => typeof value === 'string' && path.isAbsolute(value)) ||
      path.extname(installer).toLowerCase() !== '.dmg' || path.extname(bundlePath).toLowerCase() !== '.app' ||
      (targetBundlePath !== undefined && (typeof targetBundlePath !== 'string' || !path.isAbsolute(targetBundlePath) ||
        path.extname(targetBundlePath).toLowerCase() !== '.app')) ||
      !Number.isSafeInteger(pid) || pid < 2 || !Number.isFinite(timeoutMs) || timeoutMs <= 0 ||
      !Number.isFinite(readyTimeoutMs) || readyTimeoutMs <= 0) {
    throw new Error('Invalid macOS update handoff inputs');
  }

  const [installerPath, bundle, updateRoot] = await Promise.all([
    fsp.realpath(installer), fsp.realpath(bundlePath), fsp.realpath(root),
  ]);
  const targetBundle = targetBundlePath && await fsp.realpath(targetBundlePath).catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  if (inside(bundle, updateRoot) || (targetBundle && inside(targetBundle, updateRoot)) ||
      !inside(updateRoot, installerPath) ||
      !(await fsp.stat(installerPath)).isFile() || path.extname(installerPath).toLowerCase() !== '.dmg') {
    throw new Error('The macOS installer must be in the update cache outside the app bundle');
  }

  if (update && (bundle !== bundlePath || bundle !== targetBundle || targetBundlePath !== bundle ||
      !Number.isFinite(launchTimeoutMs) || launchTimeoutMs <= 0)) {
    throw new Error('Invalid macOS replacement target');
  }
  const directory = await fsp.mkdtemp(path.join(updateRoot, 'macos-handoff-'));
  const resultPath = path.join(directory, 'result.json');
  const readyPath = path.join(directory, 'ready');
  const commitPath = path.join(directory, 'commit');
  const cancelPath = path.join(directory, 'cancel');
  let cancelled = false;
  let committed = false;

  function cancel() {
    if (cancelled || fs.existsSync(resultPath)) return;
    try { fs.writeFileSync(cancelPath, '', { mode: 0o600, flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    cancelled = true;
  }

  function commit() {
    if (cancelled || fs.existsSync(cancelPath) || fs.existsSync(resultPath)) {
      throw new Error('The macOS update handoff is no longer waiting');
    }
    if (committed) return;
    fs.writeFileSync(commitPath, '', { mode: 0o600, flag: 'wx' });
    committed = true;
  }

  let child;
  let startupError;
  let plan;
  try {
    if (update) {
      plan = await replacement.prepareReplacement({ installer: installerPath, bundlePath, directory, update, stage, recheck });
      if (!plan) {
        await fsp.rm(directory, { recursive: true, force: true });
        return null;
      }
    }
    child = spawnHelper('/bin/sh', ['-c', HELPER, 'soduwork-macos-update', directory, String(pid),
      bundle, path.resolve(bundlePath), installerPath, String(Math.ceil(timeoutMs / POLL_MS)),
      targetBundle || '', targetBundlePath ? path.resolve(targetBundlePath) : '',
      ...(plan ? [...plan.args, String(Math.ceil(launchTimeoutMs / POLL_MS))] : [])], {
      cwd: directory, detached: true, stdio: 'ignore',
    });
    child.once('error', error => { startupError = error; });
    child.once('exit', code => { startupError ||= new Error(`The macOS update helper exited (${code})`); });

    const deadline = performance.now() + readyTimeoutMs;
    while (!fs.existsSync(readyPath)) {
      if (startupError) throw startupError;
      if (fs.existsSync(resultPath) || performance.now() >= deadline) {
        throw new Error('The macOS update helper did not become ready');
      }
      await delay(25);
    }
    if (startupError || fs.existsSync(resultPath)) {
      throw startupError || new Error('The macOS update helper stopped before handoff');
    }
    return { commit, cancel, resultPath };
  } catch (error) {
    if (child) {
      try { cancel(); } catch (_) { /* No commit was written. */ }
    }
    if (plan) await fsp.rm(plan.stageRoot, { recursive: true, force: true }).catch(() => {});
    // A failed detach may leave a read-only mount inside the private directory.
    if (!child && !plan) {
      for (const name of ['continuity.json', 'backup.json']) {
        await fsp.unlink(path.join(directory, name)).catch(() => {});
      }
      await fsp.rmdir(directory).catch(() => {});
    } else await fsp.rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  } finally {
    child?.unref();
  }
}

module.exports = { prepare, readResult, cancelPending, acknowledge };
