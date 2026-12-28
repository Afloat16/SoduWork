'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const source = fs.readFileSync(path.resolve(__dirname, '../../tools/github/accept-linux.cjs'), 'utf8');
test('Linux packages install the libsecret client required by Electron safeStorage', () => {
  const { build } = require('../package.json');
  assert.ok(build.deb.depends.includes('libsecret-1-0'));
  assert.ok(build.rpm.depends.includes('libsecret'));
});
async function exercise(firstRelease, overrides = {}) {
  const calls = [], reads = [], errors = [], version = '1.13.15';
  let checks;
  const state = { platform: 'linux', exitCode: undefined };
  const contract = {
    root: '/fixture', dist: '/fixture/dist',
    verify: async () => ({ version, defaultHubUrl: 'https://hub.example.test',
      artifacts: ['deb', 'rpm', 'tar.gz'].map(format => ({ name: `candidate.${format}`, format })) }),
    read: async file => {
      reads.push(file);
      if (path.basename(file) !== 'result.json') {
        return { defaultHubUrl: path.basename(file) === 'old.json' ? undefined :
          (overrides.defaultHubUrl ?? 'https://hub.example.test'),
          secureStorage: { backend: 'gnome_libsecret', roundTrip: true, ...overrides.secureStorage } };
      }
      return { ok: true, version, upgraded: !firstRelease, reinstalled: firstRelease,
        oldVersion: firstRelease ? '' : '1.13.14', nodeShimExecutable: true,
        credentialProviderDependencyVerified: path.basename(path.dirname(file)) !== 'ubuntu22-tgz',
        rpmSignatureVerified: path.basename(path.dirname(file)).endsWith('-rpm'),
        legacyUnsignedRpmBaseline: !firstRelease && !!overrides.legacy && path.basename(path.dirname(file)).endsWith('-rpm'),
        upgradeDependencyResolutionVerified: false, ...overrides.result };
    },
    acceptance: async (_platform, rows) => { checks = rows; },
  };
  const modules = {
    'node:fs/promises': { mkdtemp: async () => '/fixture/packages', mkdir: async () => {}, copyFile: async () => {}, rm: async () => {} },
    'node:path': path.posix, 'node:os': { tmpdir: () => '/fixture', userInfo: () => ({ uid: 12001 }) },
    'node:assert/strict': assert, 'node:crypto': require('node:crypto'),
    '../ci/release-artifacts.cjs': contract,
    '../ci/acceptance-common.cjs': { run: async (...args) => { calls.push(args); },
      soduworkBaseline: async key => firstRelease ? null : { path: `/fixture/${key}`, version: '1.13.14',
        ...(overrides.legacy && key.endsWith('-rpm') ? { rpmSignature: 'legacy-unsigned', sha256: 'a'.repeat(64) } : {}) } },
  };
  await vm.runInNewContext(source, { process: state, require: name => modules[name],
    console: { error: error => errors.push(error) } });
  return { calls, reads, errors, state, checks };
}

test('the Linux smoke command can load candidate inputs with only the Docker mounts', async t => {
  const { calls, errors } = await exercise(true);
  assert.deepEqual(errors, []);
  const [, args] = calls.find(([, args]) => args[0] === 'create');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-linux-mounts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {};
  for (const [index, flag] of args.entries()) {
    const value = args[index + 1];
    if (flag === '-e' && value.startsWith('SODUWORK_DEFAULT_HUB_URL='))
      env.SODUWORK_DEFAULT_HUB_URL = value.slice(value.indexOf('=') + 1);
    if (flag !== '-v') continue;
    const [host, target, mode] = value.split(':');
    if (target !== '/checks' && !target.startsWith('/client/')) continue;
    assert.equal(mode, 'ro');
    assert.ok(host.startsWith('/fixture/') && !host.includes('..') && !target.includes('..'));
    // Copy instead of linking so Node resolves relative imports inside the simulated container.
    fs.cpSync(path.resolve(__dirname, '../..', host.slice('/fixture/'.length)), path.join(root, target), {
      recursive: true, filter: file => !['node_modules', '.venv', '__pycache__'].includes(path.basename(file)),
    });
  }
  const check = () => spawnSync(process.execPath, ['--no-global-search-paths', 'checks/ci/installed-client-smoke.cjs', '--check-inputs'],
    { cwd: root, env, encoding: 'utf8', timeout: 10000 });
  const loaded = check();
  assert.equal(loaded.status, 0, loaded.error?.message || loaded.stderr);
  assert.deepEqual(JSON.parse(loaded.stdout), {
    version: require('../package.json').version, defaultHubUrl: 'https://hub.example.test',
  });
  // Reproduce the missing version-helper mount even if a previous check loaded the module.
  fs.unlinkSync(path.join(root, 'client/scripts/client-build-version.cjs'));
  const missing = check();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Cannot find module .*client-build-version\.cjs/);
});

for (const firstRelease of [true, false]) test(`Linux acceptance preserves ${firstRelease ? 'first release reinstall' : 'upgrade'} evidence`, async () => {
  const { calls, reads, errors, state, checks } = await exercise(firstRelease);
  assert.deepEqual(errors, []);
  assert.equal(state.exitCode, undefined);
  assert.equal(checks.length, 5);
  assert.ok(checks.some(row => row.name === 'fedora45-rpm'));
  for (const row of checks) {
    assert.equal(row.upgraded, !firstRelease);
    assert.equal(row.reinstalled, firstRelease);
    assert.equal(row.secureStorageBackend, 'gnome_libsecret');
    assert.equal(row.credentialProviderDependencyVerified, row.name !== 'ubuntu22-tgz');
    assert.equal(row.upgradeDependencyResolutionVerified, false);
    assert.equal(row.rpmSignatureVerified, row.name.endsWith('-rpm'));
    assert.deepEqual(reads.filter(file => path.basename(path.dirname(file)) === row.name).map(file => path.basename(file)),
      ['result.json', 'fresh.json', 'restart.json', ...(firstRelease ? [] : ['old.json']), 'restored.json']);
  }
  for (const [, args] of calls.filter(([, args]) => args[0] === 'create')) {
    assert.equal(args[args.indexOf('--cap-add') + 1], 'IPC_LOCK');
    assert.equal(args.includes('--privileged'), false);
    assert.ok(args.includes('/fixture/client/package.json:/client/package.json:ro'));
    assert.ok(args.includes('/fixture/client/main/default-hub.cjs:/client/main/default-hub.cjs:ro'));
    assert.ok(args.includes('/fixture/client/scripts/client-build-version.cjs:/client/scripts/client-build-version.cjs:ro'));
    assert.ok(args.includes('SODUWORK_DEFAULT_HUB_URL=https://hub.example.test'));
  }
  const verifies = calls.filter(([, args]) => args[0] === 'exec' && args[4] === 'verify');
  assert.equal(verifies.length, 5);
  for (const [, args] of verifies) {
    assert.equal(args.at(-1), '-');
    assert.equal(args.at(-2), firstRelease ? '-' : '1.13.14');
    if (firstRelease) assert.equal(args.at(-3), '-');
  }
  assert.equal(calls.filter(([, args]) => args[0] === 'rm').length, 5);
});

test('legacy RPM upgrade exception is hash pinned, RPM only and recorded without waiving candidate signing', async () => {
  const { calls, checks, errors } = await exercise(false, { legacy: true });
  assert.deepEqual(errors, []);
  for (const row of checks) {
    assert.equal(row.legacyUnsignedRpmBaseline, row.name.endsWith('-rpm'));
    assert.equal(row.oldSha256, row.name.endsWith('-rpm') ? 'a'.repeat(64) : undefined);
    if (row.name.endsWith('-rpm')) assert.equal(row.rpmSignatureVerified, true);
  }
  for (const [, args] of calls.filter(([, args]) => args[0] === 'exec' && args[4] === 'verify'))
    assert.equal(args.at(-1), args[5] === 'rpm' ? 'a'.repeat(64) : '-');
  const failed = await exercise(false, { legacy: true, result: { rpmSignatureVerified: false } });
  assert.equal(failed.state.exitCode, 1);
  assert.equal(failed.checks, undefined);
});

test('Linux acceptance cannot report success without RPM signature evidence', async () => {
  const { errors, state, checks } = await exercise(true, { result: { rpmSignatureVerified: false } });
  assert.equal(errors.length, 1);
  assert.equal(state.exitCode, 1);
  assert.equal(checks, undefined);
});

test('Linux acceptance rejects missing package dependencies and insecure phase evidence', async () => {
  for (const overrides of [
    { result: { credentialProviderDependencyVerified: false } },
    { result: { upgradeDependencyResolutionVerified: true } },
    { secureStorage: { backend: 'basic_text' } },
    { secureStorage: { roundTrip: false } },
    { defaultHubUrl: 'https://service.soduwork.ai' },
  ]) {
    const { calls, errors, state, checks } = await exercise(true, overrides);
    assert.equal(errors.length, 1);
    assert.equal(state.exitCode, 1);
    assert.equal(checks, undefined);
    assert.equal(calls.filter(([, args]) => args[0] === 'rm').length, 1);
  }
});
