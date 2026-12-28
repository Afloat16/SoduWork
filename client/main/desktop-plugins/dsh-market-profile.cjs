'use strict';

// Trusted host inputs only. Package contents are data here: only DSH's
// installation-owned modules may execute in the management worker.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { promises: files } = fs;
const PROFILE = 'soduwork';
const BASE = '@deepseek-ai/dsh-base';
const failure = (code, message) => Object.assign(Error(message), { code });
const invalid = () => failure('DSH_INVALID_REQUEST', 'DSH 插件来源、名称或版本无效。');
const incompatible = () => failure('DSH_INCOMPATIBLE', '该组合包与本机 DSH 或系统不兼容。');

function checkName(name) {
  if (typeof name !== 'string' || name.length > 214 || !/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(name)
    || name === BASE || name === 'node_modules') throw invalid();
}

function dshModules(root) {
  const anchor = path.join(root, 'package.json');
  const local = createRequire(anchor);
  function load(name) {
    const id = '@deepseek-ai/' + name;
    const entry = fs.realpathSync.native(local.resolve(id));
    const dir = path.join(root, 'node_modules', ...id.split('/').slice(0, 2));
    if (!entry.startsWith(dir + path.sep)) throw invalid();
    return local(entry);
  }
  return {
    anchor, boot: load('dsh-app-boot'), operations: load('dsh-plugin-manager/operations'),
    market: load('dsh-plugin-market-index'), atomic: load('dsh-atomic-write'),
  };
}

function checkTarget(market, target) {
  // Repeat the official format checks at the package-manager boundary. Never
  // feed a raw install spec (local path, tag, branch, shell argument) to pnpm.
  const { name, version, source, spec, registry } = target;
  try {
    const plugins = [{ name, versions: [{ version, source, publishTimestamp: 0 }] }];
    const index = market.parseMarketIndex({ format: 1, title: 'DSH', plugins }, 'https://example.invalid/index.json');
    const pinned = market.marketInstallTarget(name, index.plugins[0].versions[0]);
    if (spec !== pinned.spec || registry !== pinned.registry || (registry && !registry.startsWith('https://'))) throw invalid();
    return pinned;
  } catch { throw invalid(); }
}

function packageCommand(root, home) {
  // Direct JS entrypoints avoid cmd.exe, untrusted PATH executables and
  // Corepack downloads. Packaged Electron is not a Node executable.
  const win = process.platform === 'win32';
  const programs = process.env.ProgramFiles || path.resolve(process.env.SYSTEMROOT || 'C:\\Windows', '..', 'Program Files');
  const nodes = win ? [path.join(programs, 'nodejs/node.exe')] :
    ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'];
  if (!process.versions.electron) nodes.unshift(process.execPath);
  const command = nodes.find(file => fs.existsSync(file));
  const modules = path.resolve(root, '../..');
  const scripts = [path.join(modules, 'pnpm/bin/pnpm.cjs')];
  if (command) scripts.push(path.resolve(path.dirname(command), win ? 'node_modules' : '../lib/node_modules', 'pnpm/bin/pnpm.cjs'));
  const script = scripts.find(file => fs.existsSync(file));
  if (!command || !script) throw failure('DSH_PNPM_MISSING', '请先安装 Node.js 和 pnpm，再管理 DSH 插件。');
  const paths = win ? [path.join(process.env.SYSTEMROOT || 'C:\\Windows', 'System32'), path.join(programs, 'Git/cmd')] :
    ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin'];
  // The official service inherits scrubbedParentEnv. Remove the remaining
  // ambient overrides too (e.g. NODE_OPTIONS, proxy credentials and npmrc).
  const env = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]));
  if (win) Object.assign(env, { SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR });
  Object.assign(env, {
    PATH: [path.dirname(command), ...paths].join(path.delimiter), HOME: home, USERPROFILE: home,
    DSH_HOME: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
    TEMP: home, TMP: home, TMPDIR: home, CI: 'true', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig-disabled'), GIT_ALLOW_PROTOCOL: 'https',
    npm_config_ignore_scripts: 'true', npm_config_ignore_pnpmfile: 'true',
    npm_config_userconfig: path.join(home, '.npmrc-disabled'),
  });
  return { command, args: [script], env };
}

function checkBundle(api, dir, name, version) {
  const { boot, anchor } = api;
  const packageDir = path.join(dir, 'node_modules', name);
  const manifest = boot.readProfileManifest('dsh', packageDir);
  const bundle = manifest.dsh?.bundle;
  if (manifest.name !== name || manifest.version !== version || !bundle ||
      path.relative(packageDir, boot.resolveBundleDir('dsh', name, anchor, dir)) ||
      path.relative(packageDir, fs.realpathSync.native(packageDir))) throw invalid();
  if (boot.evaluatePluginCompatibility(manifest, {})) throw incompatible();
  try { boot.assertBundlePlatform(bundle.platforms, process.platform); } catch { throw incompatible(); }
  for (const patch of boot.bundlePatchPaths(packageDir, bundle)) {
    if (!fs.realpathSync.native(patch).startsWith(packageDir + path.sep)) throw invalid();
    boot.loadOverlayPatches('dsh', patch);
  }
}

function createProfile({ root, home, signal }) {
  if (!path.isAbsolute(root) || !path.isAbsolute(home)) throw invalid();
  const parent = path.join(home, 'profiles');
  const dir = path.join(parent, PROFILE);
  const backup = path.join(parent, '.soduwork-previous');
  let api;
  const read = folder => api.boot.readProfilePlugins({ binName: 'dsh', profileDir: folder, installAnchor: api.anchor });
  const rows = folder => read(folder).dependencies.map(({ name, version, enabled, bundle }) => ({
    name, version, enabled: enabled && bundle,
  }));

  async function locked(action) {
    try {
      signal?.throwIfAborted();
      api ||= dshModules(root);
      await files.mkdir(parent, { recursive: true, mode: 0o700 });
      if (path.relative(parent, fs.realpathSync.native(parent))) throw invalid();
      return await api.atomic.withFileLock(dir, async () => {
        // The stable lock lives beside the profile and survives directory swaps.
        if (fs.existsSync(backup) && !fs.existsSync(dir)) await files.rename(backup, dir);
        if (fs.existsSync(dir) && path.relative(dir, fs.realpathSync.native(dir))) throw invalid();
        return action();
      }, { waitMs: 5000, signal });
    } catch (error) {
      if (signal?.aborted) throw failure('ABORT_ERR', '操作已取消。');
      if (typeof error.code === 'string' && error.code.startsWith('DSH_')) throw error;
      throw failure('DSH_PROFILE_FAILED', '无法管理 DSH 组合包，请检查已安装的 DSH、依赖和插件版本。');
    }
  }

  // pnpm may change node_modules even on failure. Work on a private copy
  // until both DSH and our package identity checks have succeeded.
  async function change(name, target) {
    const { boot, operations, market, anchor } = api;
    const pinned = target && checkTarget(market, target);
    const options = packageCommand(root, home);
    if (!fs.existsSync(dir)) boot.initProfile(dir, [BASE]);
    const before = read(dir);
    const old = before.dependencies.find(item => item.name === name);
    if (!target && !old) throw invalid();
    if (target && old?.enabled) throw failure('DSH_ENABLED', '更新前请先停用该组合包。');
    const stage = await files.mkdtemp(path.join(parent, '.install-'));
    try {
      // pnpm stores an absolute virtualStoreDir on Windows. Relocating that
      // cache makes even "remove" fail with ERR_PNPM_UNEXPECTED_VIRTUAL_STORE.
      // Keep the lockfile and dependencies, let pnpm rebuild its local metadata.
      const modulesState = path.join(dir, 'node_modules', '.modules.yaml');
      await files.cp(dir, stage, {
        recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE,
        filter: file => file !== modulesState,
      });
      const args = pinned ? ['add', pinned.spec, '--save-exact', '--ignore-scripts', ...operations.registryArguments(pinned.registry ?? null)]
        : ['remove', name, '--config.ignore-scripts=true'];
      const result = await operations.runProfilePnpm(
        { profile: PROFILE, dir: stage, installAnchor: anchor, cwd: stage, home },
        args, {
          ...options, execution: 'service', activateNewBundles: false, idleTimeoutMs: 90000,
          lookupTimeoutMs: 15000, signal, outputBytes: 4096,
          expected: target ? { name, version: target.version } : undefined,
        });
      if (result.incompatible?.length) throw incompatible();
      if (result.exitCode !== 0) throw failure('DSH_PACKAGE_FAILED', 'DSH 包管理操作失败，请核对插件来源和网络。');
      const after = read(stage);
      if (!!target !== Object.hasOwn(after.manifest.dependencies || {}, name)) throw invalid();
      if (target) checkBundle(api, stage, name, target.version);
      // Installation never grants permission to execute the package.
      boot.writeProfileBundles(stage, after.manifest, before.manifest.dsh.profile.bundles.filter(id => id !== name));
      const installed = rows(stage);
      signal?.throwIfAborted();
      if (fs.existsSync(backup)) await files.rm(backup, { recursive: true, force: true });
      await files.rename(dir, backup);
      try { await files.rename(stage, dir); }
      catch (error) { await files.rename(backup, dir); throw error; }
      await files.rm(backup, { recursive: true, force: true }).catch(() => {});
      return installed;
    } finally {
      await files.rm(stage, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    list() { return locked(() => fs.existsSync(dir) ? rows(dir) : []); },
    async install(target) {
      checkName(target?.name);
      return locked(() => change(target.name, target));
    },
    async setEnabled(name, enabled) {
      checkName(name);
      if (typeof enabled !== 'boolean') throw invalid();
      return locked(() => {
        const { manifest, dependencies } = read(dir);
        const plugin = dependencies.find(item => item.name === name);
        if (!plugin) throw invalid();
        if (enabled) checkBundle(api, dir, name, plugin.version);
        const bundles = new Set(manifest.dsh.profile.bundles);
        if (enabled) bundles.add(name);
        else bundles.delete(name);
        api.boot.writeProfileBundles(dir, manifest, [...bundles]);
        return rows(dir);
      });
    },
    async remove(name) {
      checkName(name);
      return locked(() => change(name));
    },
  };
}

module.exports = { createProfile };
