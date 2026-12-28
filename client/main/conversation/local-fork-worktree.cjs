'use strict';

const fs = require('node:fs');
const path = require('node:path');
const folders = require('./workspace-binding.cjs');
const { execFile } = require('node:child_process');
const invalid = () => { throw Error('无法核实工作树位置或提交，请重新预览。'); };

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}
function direct(file) {
  if (fs.lstatSync(file).isSymbolicLink() || !folders.samePath(file, fs.realpathSync(file))) invalid();
}
function gitPath() {
  const roots = [process.resourcesPath && path.join(process.resourcesPath, 'shell'),
    path.resolve(__dirname, '../../.runtime/git'), process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git')];
  // Git for Windows may be installed in Program Files on a secondary drive.
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (/^[A-Za-z]:[\\/]Program Files[\\/]Git[\\/](?:bin|cmd)[\\/]?$/i.test(dir)) roots.push(path.dirname(dir));
  }
  const candidates = process.platform === 'win32'
    ? roots.filter(Boolean).map(root => path.join(root, 'cmd', 'git.exe')) : ['/usr/bin/git', '/usr/local/bin/git'];
  const bin = candidates.find(file => fs.existsSync(file));
  if (!bin) invalid();
  return bin;
}
function head(root) {
  const git = path.join(root, '.git');
  direct(git);
  if (!fs.statSync(git).isDirectory()) invalid();
  const read = file => {
    direct(file);
    if (!fs.statSync(file).isFile() || fs.statSync(file).size > 1024) invalid();
    return fs.readFileSync(file, 'utf8').trim();
  };
  const value = read(path.join(git, 'HEAD'));
  const ref = value.match(/^ref: (refs\/heads\/[A-Za-z0-9_./-]+)$/)?.[1];
  if (ref && ref.split('/').some(part => !part || part.startsWith('.'))) invalid();
  const commit = ref ? read(path.join(git, ref)) : value;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) invalid();
  return commit;
}

// Preview only reads local, loose HEAD metadata. Linked repositories, packed
// references and unverified installations do not advertise the destination.
function inspect(directory, workRoot) {
  if (!directory?.cwd) invalid();
  folders.check(directory.binding, directory.cwd);
  direct(directory.cwd);
  gitPath();
  let root = directory.cwd;
  while (!fs.existsSync(path.join(root, '.git'))) {
    if (path.dirname(root) === root) invalid();
    root = path.dirname(root);
  }
  const base = path.join(workRoot, 'chat-worktrees');
  if (inside(root, base)) invalid();
  return { root, binding: folders.capture(root), relative: path.relative(root, directory.cwd),
    base, commit: head(root) };
}

async function allocate(directory, tree, id, workRoot, current) {
  if (!/^[0-9a-f-]{36}$/.test(id) || JSON.stringify(inspect(directory, workRoot)) !== JSON.stringify(tree)) invalid();
  const { base, commit, root, relative } = tree;
  const target = path.join(base, id);
  const bin = gitPath();
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:GIT_|BASH_ENV|ENV$)/i.test(key)) delete env[key];
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' });
  async function git(cwd, ...args) {
    current();
    const opts = { cwd, env, windowsHide: true, timeout: 60000, maxBuffer: 65536 };
    const stdout = await new Promise((resolve, reject) => {
      execFile(bin, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
        '-c', 'submodule.recurse=false', ...args], opts,
      (error, value) => error ? reject(error) : resolve(value));
    });
    current();
    return stdout.trim();
  }
  direct(workRoot);
  const keys = await git(root, 'config', '--local', '--no-includes', '--name-only', '--list');
  if (/^(?:filter\.|include|extensions\.worktreeconfig|core\.worktree|core\.hookspath|core\.fsmonitor)/im.test(keys)) invalid();
  if (await git(root, 'rev-parse', '--verify', 'HEAD') !== commit) invalid();
  if (!fs.existsSync(base)) fs.mkdirSync(base, { mode: 0o700 });
  direct(base);
  const receipt = path.join(base, id + '.json');
  if (!fs.existsSync(target)) {
    if (fs.existsSync(receipt)) invalid();
    await git(root, 'worktree', 'add', '--detach', '--', target, commit);
    direct(target);
    fs.writeFileSync(receipt, JSON.stringify(folders.capture(target)), { flag: 'wx', mode: 0o600 });
  }
  direct(target);
  direct(receipt);
  folders.check(JSON.parse(fs.readFileSync(receipt, 'utf8')), target);
  if (await git(target, 'rev-parse', 'HEAD') !== commit) invalid();
  const cwd = path.join(target, relative);
  direct(cwd);
  if (!inside(target, cwd)) invalid();
  return cwd;
}

module.exports = { inspect, allocate, head, inside };
