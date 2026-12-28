'use strict';

const fs = process.versions.electron ? require('original-fs') : require('node:fs');
const path = require('node:path');
const fsp = fs.promises;
const SWAP_TOOL = 'Contents/MacOS/soduwork-update-swap';
const STAGE_NAME = /^\.soduwork-update-[a-zA-Z0-9]{6}$/;

// Only upgrade the installation we are actually running. In particular, a copy
// opened from a disk image must never replace a different user's installation.
function eligible(bundle, target) {
  if (process.platform !== 'darwin' || !bundle || bundle !== target || path.dirname(target) !== '/Applications') return false;
  try {
    if (fs.realpathSync(bundle) !== bundle) return false;
    fs.accessSync(path.dirname(bundle), fs.constants.W_OK | fs.constants.X_OK);
    const tool = path.join(bundle, SWAP_TOOL);
    fs.accessSync(tool, fs.constants.X_OK);
    return fs.realpathSync(tool) === tool && fs.lstatSync(tool).isFile();
  } catch { return false; }
}

async function directoryId(file) {
  const st = await fsp.lstat(file, { bigint: true });
  if (!st.isDirectory() || await fsp.realpath(file) !== file) throw new Error('Invalid update directory');
  return st.dev + ':' + st.ino;
}

// Record which directories may be exchanged while the old client is alive.
// The unprivileged native tool checks both identities again at exchange time.
async function prepareReplacement({ installer, bundlePath, directory, update, stage, recheck }) {
  const { version, arch, sha256, currentVersion } = update;
  const installedId = await directoryId(bundlePath);
  const staged = await stage({ installer, bundlePath, directory, version, currentVersion, arch, sha256 });
  const { stageRoot, stagedBundle, cdHash } = staged;
  if (path.dirname(stageRoot) !== path.dirname(bundlePath) ||
      !STAGE_NAME.test(path.basename(stageRoot)) ||
      stagedBundle !== path.join(stageRoot, path.basename(bundlePath))) {
    throw new Error('Invalid macOS update stage');
  }
  try {
    const rootId = await directoryId(stageRoot);
    const stagedId = await directoryId(stagedBundle);
    if (!/^[a-f0-9]{40}$/.test(cdHash) || await directoryId(bundlePath) !== installedId) {
      throw Object.assign(new Error('App changed during preparation'), { invalidPackage: true });
    }
    const continuity = require('./local-schedule-installation').macUpgradeIdentity(
      bundlePath, stagedBundle, currentVersion, version, path.dirname(path.dirname(directory)));
    if (continuity) {
      await fsp.writeFile(path.join(directory, 'continuity.json'), JSON.stringify(continuity), { flag: 'wx', mode: 0o600 });
    }
    // Mounting and copying a large image can outlast the Hub's first drain lease.
    if (recheck && !await recheck()) {
      await fsp.rm(stageRoot, { recursive: true, force: true });
      return null;
    }
    // A slow launch can outlive the detached helper. Store only the sibling
    // name and immutable directory identities, never an arbitrary delete path.
    await fsp.writeFile(path.join(directory, 'backup.json'), JSON.stringify({
      name: path.basename(stageRoot), rootId, installedId, stagedId,
    }), { flag: 'wx', mode: 0o600 });
    return { stageRoot, args: [stageRoot, rootId, installedId, stagedId, cdHash, arch === 'x64' ? 'x86_64' : 'arm64'] };
  } catch (error) {
    await fsp.rm(stageRoot, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function retireBackup(directory, bundle) {
  const file = path.join(directory, 'backup.json');
  const record = await fsp.lstat(file);
  if (!record.isFile() || record.size > 512) return;
  const { name, rootId, installedId, stagedId } = JSON.parse(await fsp.readFile(file, 'utf8'));
  if (typeof name !== 'string' || !STAGE_NAME.test(name)) return;
  const stage = path.join(path.dirname(bundle), name);
  const backup = path.join(stage, path.basename(bundle));
  const root = await fsp.lstat(stage);
  if (root.uid !== process.getuid() || (root.mode & 0o077) ||
      await directoryId(stage) !== rootId || await directoryId(bundle) !== stagedId ||
      await directoryId(backup) !== installedId) return;
  // Race the helper's final marker check. Only one side owns late cleanup.
  await fsp.mkdir(path.join(directory, 'cleanup'), { mode: 0o700 });
  await fsp.rm(backup, { recursive: true, force: true });
  await fsp.rmdir(stage);
}

// Embedded in the detached shell. No user-supplied text is parsed as shell code.
// Keep the previous app until the new main process confirms its version and path.
const script = String.raw`
shift 8
stage_root=$1
root_id=$2
original_id=$3
staged_id=$4
code_hash=$5
cpu=$6
launch_checks=$7
# At 250 ms per poll, allow up to 20 seconds for open and 3 minutes for
# deep signature verification, matching the preflight command deadlines.
open_checks=80
verify_checks=720
if [ -n "$launch_checks" ] && [ "$launch_checks" -lt "$open_checks" ]; then
  open_checks=$launch_checks
fi
staged="$stage_root/$(/usr/bin/basename "$bundle")"
swap_tool=${SWAP_TOOL}
discard_id=$staged_id

same_directory() {
  [ -d "$1" ] && [ ! -L "$1" ] && [ "$(/usr/bin/stat -f '%d:%i' "$1")" = "$2" ]
}

cleanup_stage() {
  [ -n "$stage_root" ] && [ -n "$discard_id" ] || return 0
  same_directory "$stage_root" "$root_id" && same_directory "$staged" "$discard_id" || return 0
  /bin/rm -rf "$staged"
  /bin/rmdir "$stage_root"
}

swap() {
  "$1/$swap_tool" "$(/usr/bin/dirname "$bundle")" "$(/usr/bin/basename "$stage_root")" \
    "$(/usr/bin/basename "$bundle")" "$root_id" "$2" "$3"
}

# Bound the external checks after Electron has quit. Only stop the individual
# utility we started. Never interrupt the atomic swap or a launched app.
run_limited() {
  polls=$1
  shift
  "$@" &
  utility=$!
  while kill -0 "$utility" 2>/dev/null; do
    if [ "$polls" -le 0 ]; then
      kill -KILL "$utility" 2>/dev/null || break
      wait "$utility" 2>/dev/null
      return 124
    fi
    /bin/sleep 0.25
    polls=$((polls - 1))
  done
  wait "$utility"
}

launch_bundle_app() {
  # Launch Services does not necessarily inherit a custom packaged profile.
  if [ -n "$SODUWORK_USER_DATA" ]; then
    run_limited "$open_checks" /usr/bin/open "$bundle" --env "SODUWORK_USER_DATA=$SODUWORK_USER_DATA"
  else
    run_limited "$open_checks" /usr/bin/open "$bundle"
  fi
}

publish_continuity() {
  [ -f "$state_dir/continuity.json" ] || return 0
  [ ! -d "$continuity" ] && /bin/mv -f "$state_dir/continuity.json" "$continuity"
}

start_update() {
  same_directory "$bundle" "$original_id" && same_directory "$stage_root" "$root_id" &&
    same_directory "$staged" "$staged_id" || finish target-changed false
  # Recheck the exact code directory verified before shutdown, not just any valid signature.
  run_limited "$verify_checks" /usr/bin/codesign --verify --deep --strict --architecture "$cpu" "$staged" ||
    finish invalid-package false relaunch
  actual=$(run_limited 80 /usr/bin/codesign -d --verbose=4 --architecture "$cpu" "$staged" 2>&1 |
    /usr/bin/awk -F= '$1 == "CDHash" { print $2 }')
  [ "$actual" = "$code_hash" ] || finish invalid-package false relaunch
  # Signature verification takes time. A user may have reopened the old app.
  current=$(processes) || finish process-check-failed false
  [ "$current" = "|" ] && [ ! -f "$state_dir/cancel" ] || finish cancelled false
  swap "$bundle" "$original_id" "$staged_id" || finish replace-failed false relaunch
  discard_id=
  continuity="$state_dir/../macos-continuity.json"
  # Publish the one-use installation identity before the new scheduler starts.
  # An existing directory at the destination must not capture the receipt.
  # Launch Services can accept a request before open(1) times out.
  if publish_continuity && { launch_bundle_app || [ "$?" = 124 ]; }; then
    while [ "$launch_checks" -gt 0 ]; do
      if [ -f "$state_dir/launched" ]; then
        discard_id=$original_id
        finish launched false
      fi
      launch_checks=$((launch_checks - 1))
      /bin/sleep 0.25
    done
  fi
  # Never replace a running or unobservable process, even on an open(1) error.
  current=$(processes) || finish launch-unconfirmed false
  if [ -f "$state_dir/launched" ]; then
    discard_id=$original_id
    finish launched false
  fi
  [ "$current" = "|" ] || finish launch-unconfirmed false
  same_directory "$stage_root" "$root_id" && same_directory "$staged" "$original_id" &&
    swap "$staged" "$staged_id" "$original_id" || finish rollback-failed false reveal
  discard_id=$staged_id
  /bin/rm -f "$continuity"
  finish rolled-back false relaunch
}
`;

module.exports = { eligible, prepareReplacement, retireBackup, script };
