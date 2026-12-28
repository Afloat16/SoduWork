'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createRequire } = require('node:module');
const { createProfile } = require('./desktop-plugins/dsh-market-profile.cjs');

const pkg = '@example/sw-demo';
const target = {
  name: pkg, version: '1.2.3', spec: pkg + '@1.2.3',
  registry: 'https://registry.example.invalid/', source: { type: 'npm', registry: 'https://registry.example.invalid/' },
};
const optional = { skip: !process.env.SODUWORK_TEST_DSH_ROOT && 'Set SODUWORK_TEST_DSH_ROOT to test the native DSH package manager' };

function sandbox(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-dsh-packages-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'managed'), root = path.join(base, 'node_modules/@deepseek-ai/dsh');
  const dir = path.join(home, 'profiles/soduwork');
  return { base, root, home, dir, profile: createProfile({ root, home }) };
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test('profile only accepts package names, not paths, options, specifiers or the base bundle', async t => {
  const { profile, home } = sandbox(t);
  for (const name of [null, '.', '../outside', '@example/..', 'link:abc', '-rf', 'abc@1', '@deepseek-ai/dsh-base']) {
    await assert.rejects(profile.remove(name), { code: 'DSH_INVALID_REQUEST' });
    await assert.rejects(profile.install({ ...target, name }), { code: 'DSH_INVALID_REQUEST' });
    await assert.rejects(profile.setEnabled(name, true), { code: 'DSH_INVALID_REQUEST' });
  }
  await assert.rejects(profile.setEnabled(pkg, 'false'), { code: 'DSH_INVALID_REQUEST' });
  assert.equal(fs.existsSync(home), false);
});

test('an absent DSH installation cannot leak local paths in errors or initialize another profile', async t => {
  const { home, profile } = sandbox(t);
  await assert.rejects(profile.list(), error => error.code === 'DSH_PROFILE_FAILED' && !error.message.includes(home));
  assert.equal(fs.existsSync(home), false);
});

// Use the actual DSH operations/boot/index APIs. A local fake pnpm produces
// synthetic bundles without contacting an external registry or running JS.
function native(t) {
  const fixture = sandbox(t);
  const { root, base } = fixture;
  const local = createRequire(path.resolve(process.env.SODUWORK_TEST_DSH_ROOT, 'package.json'));
  for (const name of ['dsh-app-boot', 'dsh-plugin-manager/operations', 'dsh-plugin-market-index', 'dsh-atomic-write']) {
    const id = '@deepseek-ai/' + name;
    write(path.join(root, 'node_modules', id, 'index.js'), 'module.exports = require(' + JSON.stringify(local.resolve(id)) + ');');
  }
  write(path.join(base, 'node_modules/pnpm/bin/pnpm.cjs'), `
    const fs = require('node:fs');
    const args = process.argv.slice(2), [command, spec] = args;
    const git = spec.startsWith('git+https://');
    const name = '@example/sw-demo', version = git ? '1.2.3' : spec.slice(spec.lastIndexOf('@')+1);
    if (command === 'view') { console.log(JSON.stringify({ name, version })); process.exit(0); }
    const dir = './node_modules/' + name;
    const manifest = JSON.parse(fs.readFileSync('package.json'));
    if (process.env.npm_config_ignore_scripts !== 'true' || process.env.SW_DUMMY_SESSION) process.exit(7);
    if (command === 'add') {
      if (!args.includes('--ignore-scripts') || !args.includes('--save-exact') ||
          (!git && !args.includes('--registry=https://registry.example.invalid/'))) process.exit(9);
      fs.mkdirSync(dir, { recursive: true });
      const plugin = {name, version, dsh: {bundle: {patch: './cordis.patch.yml'}}};
      if (version === '2.0.0') plugin.engines = {dsh: '>=999.0.0'};
      if (version === '3.0.0') plugin.name = 'wrong-name';
      if (version === '4.0.0') delete plugin.dsh;
      fs.writeFileSync(dir + '/package.json', JSON.stringify(plugin));
      fs.writeFileSync(dir + '/index.js', 'throw Error("Package code must not run")');
      fs.writeFileSync(dir + '/cordis.patch.yml', '- insert: [{ id: hello, name: "@example/sw-demo" }]');
      manifest.dependencies[name] = version;
    } else if (command === 'remove') {
      if (spec !== name || !args.includes('--config.ignore-scripts=true')) process.exit(8);
      fs.rmSync(dir, { recursive: true, force: true });
      delete manifest.dependencies[name];
    } else if (command !== 'install') process.exit(5);
    fs.writeFileSync('package.json', JSON.stringify(manifest));
    if (version === '5.0.0') process.exit(1);
  `);
  return fixture;
}

test('market target must exactly match its validated pinned release and registry', optional, async t => {
  const { profile, dir } = native(t);
  for (const change of [
    { spec: 'file:../../untrusted' }, { version: 'latest' }, { registry: 'https://alternate.invalid/' },
    { source: { type: 'git', url: 'https://example.invalid/example.git', commit: 'main' } },
    { source: { type: 'npm', registry: 'http://example.invalid/' }, registry: 'http://example.invalid/' },
  ]) await assert.rejects(profile.install({ ...target, ...change }), { code: 'DSH_INVALID_REQUEST' });
  assert.equal(fs.existsSync(dir), false);
});

test('a Git bundle pins both repository commit and package subdirectory', optional, async t => {
  const { profile } = native(t);
  const source = { type: 'git', url: 'https://example.invalid/dsh/repo', commit: 'a'.repeat(40), path: 'packages/example' };
  const spec = 'git+' + source.url + '.git#' + source.commit + '&path:/' + source.path;
  const release = { name: pkg, version: '1.2.3', source, spec };
  await assert.rejects(profile.install({ ...release, spec: spec + '/other' }), { code: 'DSH_INVALID_REQUEST' });
  assert.deepEqual(await profile.install(release), [{ name: pkg, version: '1.2.3', enabled: false }]);
});

test('native profile install is inert, activation is explicit and removing leaves the base intact', optional, async t => {
  const { profile, dir, home } = native(t);
  const original = process.env.SW_DUMMY_SESSION;
  process.env.SW_DUMMY_SESSION = 'synthetic';
  t.after(() => {
    if (original === undefined) delete process.env.SW_DUMMY_SESSION;
    else process.env.SW_DUMMY_SESSION = original;
  });
  const active = () => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'))).dsh.profile.bundles;
  const row = { name: pkg, version: target.version, enabled: false };
  assert.deepEqual(await profile.list(), []);
  assert.deepEqual(await profile.install(target), [row]);
  assert.deepEqual(active(), ['@deepseek-ai/dsh-base']);
  assert.deepEqual(await profile.setEnabled(pkg, true), [{ ...row, enabled: true }]);
  await profile.setEnabled(pkg, true);
  assert.deepEqual(active(), ['@deepseek-ai/dsh-base', pkg]);
  await assert.rejects(profile.install(target), { code: 'DSH_ENABLED' });
  assert.deepEqual(await profile.setEnabled(pkg, false), [row]);
  await profile.setEnabled(pkg, true);
  assert.deepEqual(await profile.remove(pkg), []);
  assert.deepEqual(active(), ['@deepseek-ai/dsh-base']);
  assert.deepEqual(fs.readdirSync(path.join(home, 'profiles')), ['soduwork']);
});

test('invalid bundle, incompatible version, name substitution or pnpm failure preserve previous files', optional, async t => {
  const { profile, dir } = native(t);
  const initial = await profile.install(target);
  const installedFile = path.join(dir, 'node_modules', pkg, 'package.json');
  const before = fs.readFileSync(installedFile, 'utf8');
  for (const version of ['2.0.0', '3.0.0', '4.0.0', '5.0.0']) {
    await assert.rejects(profile.install({ ...target, spec: pkg + '@' + version, version }));
    assert.equal(fs.readFileSync(installedFile, 'utf8'), before);
    assert.deepEqual(await profile.list(), initial);
  }
  const damaged = JSON.parse(before);
  damaged.dsh.bundle.patch = '../outside.yml';
  fs.writeFileSync(installedFile, JSON.stringify(damaged));
  await assert.rejects(profile.setEnabled(pkg, true));
  assert.deepEqual(await profile.list(), initial);
});

test('real offline pnpm keeps scoped bundles hoisted across staged installs and removals', optional, async t => {
  const pnpm = path.resolve(process.env.SODUWORK_TEST_DSH_ROOT, '../../pnpm/bin/pnpm.cjs');
  const tar = process.platform === 'win32' ? path.join(process.env.SYSTEMROOT, 'System32/tar.exe') : '/usr/bin/tar';
  if (!fs.existsSync(pnpm) || !fs.existsSync(tar)) return t.skip('Requires pnpm alongside DSH and the system tar');
  const { profile, base, dir } = native(t);
  const archives = {};
  const packages = [pkg, '@example/sw-other'];
  for (const [i, name] of packages.entries()) {
    const archive = path.join(base, 'example-' + i + '.tgz');
    write(path.join(base, 'package/package.json'), JSON.stringify({
      name, version: target.version, dsh: { bundle: { patch: './cordis.patch.yml' } },
      scripts: { postinstall: 'node -e "process.exit(7)"' },
    }));
    write(path.join(base, 'package/cordis.patch.yml'), '- insert: [{ id: example' + i + ', name: "' + name + '" }]');
    require('node:child_process').execFileSync(tar, ['-czf', archive, 'package'], { cwd: base, windowsHide: true });
    archives[name + '@' + target.version] = archive;
  }
  // The production target validator receives its usual pinned spec. Only
  // this temporary test pnpm entry substitutes an offline synthetic tarball.
  write(path.join(base, 'node_modules/pnpm/bin/pnpm.cjs'), 'const archives = ' + JSON.stringify(archives) + ';\n' +
    'if (process.argv[2] === "view") { console.log("{}"); process.exit(0); }\n' +
    'if (process.argv[2] === "add") process.argv[3] = "file:" + archives[process.argv[3]];\n' +
    'process.argv.push("--config.offline=true");\n' +
    'require(' + JSON.stringify(pnpm) + ');\n');
  for (const name of packages) {
    await profile.install({ ...target, name, spec: name + '@' + target.version });
    assert.equal(fs.lstatSync(path.join(dir, 'node_modules', name)).isSymbolicLink(), false);
    await profile.setEnabled(name, true);
  }
  assert.deepEqual(await profile.remove(pkg), [{ name: packages[1], version: target.version, enabled: true }]);
  assert.equal(fs.existsSync(path.join(dir, 'node_modules', pkg)), false);
  assert.deepEqual(await profile.remove(packages[1]), []);
});
