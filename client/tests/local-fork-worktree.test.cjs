'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { head, inside, inspect, allocate } = require('../main/conversation/local-fork-worktree.cjs');
const folders = require('../main/conversation/workspace-binding.cjs');

test('never resolve a selected reference outside the repository', t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fork-repo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/../../other');
  assert.throws(() => head(root));
  assert.equal(inside(root, root + '-other'), false);
  assert.equal(inside(root, path.join(root, 'src')), true);
});

test('an independent checkout uses the reviewed commit and preserves dirty and untracked parent files',
  { skip: process.env.SODUWORK_TEST_FORK_GIT !== '1' }, async t => {
    // macOS exposes its temporary directory via /var, a symlink to /private/var.
    const root = fs.mkdtempSync(path.join(fs.realpathSync(require('node:os').tmpdir()), 'fork-worktree-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repository'), cwd = path.join(repo, 'web');
    fs.mkdirSync(cwd, { recursive: true });
    const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true, encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
    git('init', '--quiet');
    const name = path.join(cwd, 'game.js');
    fs.writeFileSync(name, 'v1');
    git('add', 'web/game.js');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-s', '-m', 'Create synthetic example');
    fs.writeFileSync(name, 'v2');
    fs.writeFileSync(path.join(cwd, 'private.txt'), 'untracked');
    const before = git('status', '--porcelain');
    const directory = { cwd, binding: folders.capture(cwd) };
    const plan = inspect(directory, root);
    const id = require('node:crypto').randomUUID();
    const checkout = await allocate(directory, plan, id, root, () => {});
    assert.equal(path.basename(checkout), 'web');
    assert.equal(fs.readFileSync(path.join(checkout, 'game.js'), 'utf8'), 'v1');
    assert.equal(fs.existsSync(path.join(checkout, 'private.txt')), false);
    fs.writeFileSync(path.join(checkout, 'game.js'), 'v3');
    assert.equal(await allocate(directory, plan, id, root, () => {}), checkout);
    assert.equal(fs.readFileSync(name, 'utf8'), 'v2');
    assert.equal(git('status', '--porcelain'), before);
    await assert.rejects(allocate(directory, { ...plan, commit: 'a'.repeat(40) }, id, root, () => {}));
  });
