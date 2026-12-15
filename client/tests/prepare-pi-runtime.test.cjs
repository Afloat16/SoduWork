'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { preparePiRuntime } = require('../scripts/prepare-pi-runtime.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runtime-layout-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packages = { '': {} };
  function add(name, version, metadata = {}) {
    packages[name] = { version, ...metadata };
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = ' + JSON.stringify(version));
  }
  const name = '@earendil-works/pi-coding-agent';
  add('node_modules/' + name, require('../package.json').dependencies[name]);
  const core = path.join(root, 'node_modules', name, 'dist/core');
  fs.mkdirSync(path.join(core, 'extensions'), { recursive: true });
  for (const file of ['extensions/loader.js', 'agent-session.js', 'settings-manager.js']) {
    fs.copyFileSync(path.join(__dirname, '../node_modules', name, 'dist/core', file), path.join(core, file));
  }
  function run() {
    fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({ packages }));
    return preparePiRuntime(root);
  }
  return { root, core, packages, add, run };
}

test('the staged SDK contains both compatibility patches even without npm prebuild', t => {
  const f = fixture(t);
  const { output } = f.run();
  const core = path.join(output, path.relative(f.root, f.core));
  assert.match(fs.readFileSync(path.join(core, 'extensions/loader.js'), 'utf8'), /SODUWORK_GLOBAL_EXTENSION_FACTORY_CACHE/);
  assert.match(fs.readFileSync(path.join(core, 'settings-manager.js'), 'utf8'), /delayScheduleMs: Array.isArray/);
  assert.match(fs.readFileSync(path.join(core, 'agent-session.js'), 'utf8'), /this\.soduworkRetryPolicy\?\./);
});

test('staging rejects missing or incompatible SDK internals', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.core, 'agent-session.js'), 'export class AgentSession {}');
  assert.throws(f.run, /agent-session\.js: unsupported agent retry layout/);
  fs.unlinkSync(path.join(f.core, 'extensions/loader.js'));
  assert.throws(f.run, /loader\.js: missing file/);
  assert.equal(fs.existsSync(path.join(f.root, '.runtime/pi/runtime-packages.json')), false);
});

test('production staging preserves hoisted and nested versions and excludes build-only packages', t => {
  const f = fixture(t);
  f.add('node_modules/dependency', '2.0.0');
  f.add('node_modules/@earendil-works/pi-coding-agent/node_modules/dependency', '1.0.0');
  f.add('node_modules/build-only', '9.0.0', { dev: true });
  f.add('node_modules/@earendil-works/pi-coding-agent/node_modules/dev-only', '9.0.0', { dev: true });
  f.packages['node_modules/other-platform'] = { version: '1.0.0', optional: true };
  const { output } = f.run();
  const sdk = path.join(output, 'node_modules/@earendil-works/pi-coding-agent');
  assert.equal(require(path.join(sdk, 'node_modules/dependency')), '1.0.0');
  assert.equal(require(path.join(output, 'node_modules/dependency')), '2.0.0');
  assert.equal(fs.existsSync(path.join(output, 'node_modules/build-only')), false);
  assert.equal(fs.existsSync(path.join(sdk, 'node_modules/dev-only')), false);
  fs.writeFileSync(path.join(output, 'stale.js'), 'stale');
  f.run();
  assert.equal(fs.existsSync(path.join(output, 'stale.js')), false);
});

test('missing or mismatched required runtime dependencies fail before staging', t => {
  const f = fixture(t);
  f.packages['node_modules/missing'] = { version: '1.0.0' };
  assert.throws(f.run, /Missing locked runtime package/);
  f.add('node_modules/missing', '1.0.0');
  f.packages['node_modules/missing'].version = '2.0.0';
  assert.throws(f.run, /differs from lock/);
});

test('unsafe package paths and linked dependencies cannot enter runtime staging', t => {
  const f = fixture(t);
  f.packages['node_modules/../../outside'] = { version: '1.0.0' };
  assert.throws(f.run, /Unsupported runtime package path/);
  delete f.packages['node_modules/../../outside'];
  f.packages['node_modules/linked'] = { link: true };
  assert.throws(f.run, /Unsupported runtime package path/);
});

test('installer resource copying preserves the staged SDK used by the packaged loader and gate', async t => {
  const f = fixture(t);
  f.add('node_modules/dependency', '2.0.0');
  f.add('node_modules/@earendil-works/pi-coding-agent/node_modules/dependency', '1.0.0');
  const dist = path.join(f.root, 'node_modules/@earendil-works/pi-coding-agent/dist');
  fs.writeFileSync(path.join(dist, 'index.js'), "module.exports = require('dependency');");
  fs.writeFileSync(path.join(dist, 'cli.js'), '// fixture CLI');
  f.run();
  const resources = path.join(f.root, 'resources');
  const { FileMatcher, copyFiles } = require('app-builder-lib/out/fileMatcher');
  const mappings = require('../package.json').build.extraResources.filter(row => row.to === 'pi' || row.to.startsWith('pi/'));
  for (const row of mappings) await copyFiles([new FileMatcher(
    path.join(f.root, row.from), path.join(resources, row.to), value => value, row.filter)]);
  const previous = process.resourcesPath;
  t.after(() => { process.resourcesPath = previous; });
  process.resourcesPath = resources;
  const entry = require('../main/pi-session/session-helpers').entryCandidates({ isPackaged: true })[0];
  assert.equal(require(entry), '1.0.0', 'the packaged SDK resolves its copied nested dependency');
  assert.equal(require(path.join(resources, 'pi/node_modules/dependency')), '2.0.0');
  const retryTargets = require('../scripts/patch-pi-retry-schedule.cjs')
    .candidateFiles({ root: f.root, resourcesPath: resources }).filter(file => file.startsWith(resources + path.sep));
  assert.equal(retryTargets.length, 2);
  for (const file of retryTargets) assert.equal(path.dirname(path.dirname(file)), path.dirname(entry));
  const gate = require('../scripts/verify-runtime.cjs');
  const manifest = gate.readManifest(path.resolve(__dirname, '..'));
  fs.writeFileSync(path.join(resources, 'runtime-manifest.json'), JSON.stringify(manifest));
  for (const relative of gate.requiredFiles(manifest, 'linux').filter(name => !name.startsWith('pi/'))) {
    const file = path.join(resources, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'fixture');
  }
  assert.equal(gate.verify(f.root, 'linux', { packaged: true }).ok, true);
  fs.unlinkSync(path.join(resources, 'pi/node_modules/@earendil-works/pi-coding-agent/dist/cli.js'));
  assert.throws(() => gate.verify(f.root, 'linux', { packaged: true }), /missing or empty/);
});
