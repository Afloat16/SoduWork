'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { pathToFileURL } = require('node:url');
const loader = require('../main/pi-session/sdk-loader');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-sdk-loader-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('soduwork-sdk-loader-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  return root;
}

test('concurrent cold loads share one SDK instance and preserve public exports', async t => {
  const root = fixture(t), entry = path.join(root, 'index.js');
  fs.writeFileSync(entry, 'export const marker={}; export function createAgentSession(){return marker};');
  const first = loader.load(entry), second = loader.load(entry);
  assert.equal(first, second);
  const sdk = await first;
  assert.equal(sdk, await import(pathToFileURL(entry).href));
  assert.equal(sdk.createAgentSession(), sdk.marker);
});

test('optional warmup files do not mask authoritative SDK import failures', async t => {
  const root = fixture(t), entry = path.join(root, 'index.js');
  fs.writeFileSync(entry, 'throw new Error("SDK installation damaged");');
  await assert.rejects(loader.load(entry), /SDK installation damaged/);
  await assert.rejects(loader.load(entry), /SDK installation damaged/);
});

test('Pi prewarm loads the lazy chat transport once without opening a conversation or calling the model', async t => {
  const root = fixture(t), entry = path.join(root, 'index.js');
  const ai = path.join(root, 'node_modules', '@earendil-works', 'pi-ai');
  fs.mkdirSync(path.join(ai, 'api'), { recursive: true });
  fs.writeFileSync(entry, 'export function createAgentSession() { throw Error("unexpected conversation"); }');
  fs.writeFileSync(path.join(ai, 'package.json'), JSON.stringify({ type: 'module', exports: './index.js' }));
  fs.writeFileSync(path.join(ai, 'index.js'), 'export const calls = [];');
  fs.writeFileSync(path.join(ai, 'api', 'openai-completions.js'),
    'import { calls } from "../index.js"; calls.push("import"); export function stream() { calls.push("request"); }');
  const session = require('../main/pi-session/session');
  const entries = t.mock.method(require('../main/pi-session/session-helpers'), 'entryCandidates', () => [entry]);
  t.mock.method(require('../main/pi-session/model-config'), 'prepare', async () => ({ ok: true }));
  const results = await Promise.all([session.prewarm({}, null), session.prewarm({}, null)]);
  assert.ok(results.every(r => r.ok));
  assert.deepEqual(results[0].sdk.thinkingApi.calls, ['import']);
  assert.equal(entries.mock.callCount(), 1);

  // The actual worker prepares the bundled command runtime as well. The first
  // conversation must not launch another process for the same environment.
  const shell = require('../main/pi-session/shell-runtime');
  const resolve = shell.resolveAsync;
  const bin = path.join(root, 'shell', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'bash.exe'), 'fixture');
  const launches = [];
  const options = { platform: 'win32', env: {}, resourceRoot: root, clientRoot: root,
    run: async file => { launches.push(file); return {status: 0, stdout: 'SODUWORK_SHELL_OK\n'}; } };
  t.mock.method(require('../main/agent-runtime/process-context'), 'current', () => ({}));
  t.mock.method(shell, 'resolveAsync', opts => resolve({ ...options, ...opts }));
  const warm = () => session.prewarm({}, { clientId: 'synthetic' }, 'fixture');
  await Promise.all([warm(), warm()]);
  assert.deepEqual(launches, [path.join(bin, 'bash.exe')], 'prime the bundle during worker warmup');
  assert.ok(require.cache[require.resolve('../main/pi-session/session-send')], 'load the first-turn code before send');
  assert.equal((await shell.resolveAsync()).shellPath, launches[0]);
  assert.equal(launches.length, 1, 'opening the first session reuses the successful probe');
  assert.deepEqual(results[0].sdk.thinkingApi.calls, ['import']);
});

test('warmup follows nested import exports and respects missing subpaths', async t => {
  const root = fixture(t), entry = path.join(root, 'index.js');
  const pkg = path.join(root, 'node_modules', 'example'); fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ exports: {
    '.': { types: './types.d.ts', import: { default: './esm.js' }, require: './cjs.cjs' },
    './feature': { node: { import: './feature.js' } },
    './require-only': { require: './cjs.cjs' },
    './array': ['./fallback.js'],
  } }));
  assert.equal(await loader.resolveStage(entry, 'example'), path.join(pkg, 'esm.js'));
  assert.equal(await loader.resolveStage(entry, 'example/feature'), path.join(pkg, 'feature.js'));
  assert.equal(await loader.resolveStage(entry, 'example/missing'), '');
  assert.equal(await loader.resolveStage(entry, 'example/require-only'), '');
  assert.equal(await loader.resolveStage(entry, 'example/array'), '');
});
