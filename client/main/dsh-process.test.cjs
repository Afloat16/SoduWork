'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { createDshProcess } = require('./desktop-plugins/dsh-process.cjs');

// Synthetic packages verify the actual process boundary without installing DSH.
function fixture(t, options = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-test-dsh-')));
  const log = path.join(root, 'events');
  const events = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  const moduleDir = name => path.join(root, 'node_modules', '@deepseek-ai', name);
  function pkg(name, source, version = '0.3.0') {
    const dir = name === 'dsh' ? root : moduleDir(name);
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/' + name,
      type: 'module', version }));
    fs.writeFileSync(path.join(dir, 'lib', 'index.js'), [
      'import { appendFileSync, realpathSync } from "node:fs"',
      'function note(text) { appendFileSync(' + JSON.stringify(log) + ', text + "\\n") }',
      source,
    ].join('\n'));
  }
  pkg('dsh', 'throw Error("Do not run the CLI")');
  pkg('cordis', [
    'export class Context {',
    '  constructor() {',
    '    if (process.env.SODUWORK_FAKE_TOKEN || realpathSync(process.env.HOME) !== realpathSync(process.cwd())) throw Error("env");',
    '    note("start:" + process.pid); note(process.cwd());',
    '    this.fiber = { dispose: async () => { await Promise.resolve(); note("disposed") } };',
    '  }',
    '  provide(name, service) { this[name] = service }',
    '  async plugin(plugin) { return plugin.apply(this) }',
    '}',
  ].join('\n'), '4.2.1');
  pkg('dsh-skill', 'export default { apply(ctx) { ctx.skills = {}; note("skills") } }');
  function badge(list = 'return [metadata]') {
    const assets = path.join(moduleDir('dsh-skill-badge'), 'assets');
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, 'dsh-badge.md'), 'demo');
    pkg('dsh-skill-badge', [
      'const metadata = { name: "dsh-badge", description: "badge", path: "/private",',
      '  invocation: { modelInvocable: true, userInvocable: true, token: "secret" } };',
      'export function apply(ctx) {',
      '  note("badge");',
      '  ctx.skills.list = async ({ signal }) => { note("list"); ' + list + ' };',
      '  ctx.skills.get = async name => ({ ...metadata, name, content: "demo", metadata: { secret: true } });',
      '}',
    ].join('\n'));
  }
  badge();
  const worker = createDshProcess({ root, ...options });
  t.after(async () => {
    await worker.dispose();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { worker, events, root, badge, moduleDir };
}

async function until(test) {
  const end = Date.now() + 5000;
  while (!test() && Date.now() < end) await delay(25);
  assert.ok(test());
}

test('DSH methods, argument shapes and request bytes are checked before launch', async t => {
  const { worker, events } = fixture(t);
  for (const [method, params] of [
    ['tools.run', {}], ['constructor', {}], ['skills.list', { root: 'other' }],
    ['skills.get', { name: 'another' }], ['skills.get', { name: 'dsh-badge', url: 'x' }],
    ['table.read', { path: 'file.csv' }], ['table.read', { text: '表'.repeat(22000) }],
    ['table.read', { get text() { throw Error('should never execute'); } }],
  ]) await assert.rejects(worker.call(method, params), { code: 'DSH_INVALID_REQUEST' });
  await assert.rejects(worker.call('skills.list', {}, AbortSignal.abort()), { name: 'AbortError' });
  await worker.dispose();
  await assert.rejects(worker.call('skills.list'), { code: 'DSH_DISPOSED' });
  assert.deepEqual(events(), []);
});

test('DSH loads lazily outside the host, shares concurrent calls and unloads after idle', async t => {
  const { worker, events } = fixture(t, { idleMs: 150 });
  const previous = process.env.SODUWORK_FAKE_TOKEN;
  process.env.SODUWORK_FAKE_TOKEN = 'test-only';
  t.after(() => {
    if (previous === undefined) delete process.env.SODUWORK_FAKE_TOKEN;
    else process.env.SODUWORK_FAKE_TOKEN = previous;
  });
  const result = await worker.call('table.read', { text: '\uFEFFx,y\r\n"a,b","c""d"\n"e\nf",\n' });
  assert.deepEqual(result.rows, [['x', 'y'], ['a,b', 'c"d'], ['e\nf', '']]);
  assert.equal(events().length, 2);
  const [pid, cwd] = events();
  assert.notEqual(pid, 'start:' + process.pid);
  assert.notEqual(cwd, process.cwd());
  const [list, skill] = await Promise.all([
    worker.call('skills.list'), worker.call('skills.get', { name: 'dsh-badge' }),
  ]);
  const metadata = { name: 'dsh-badge', description: 'badge',
    invocation: { modelInvocable: true, userInvocable: true } };
  assert.deepEqual(list, [metadata]);
  assert.deepEqual(skill, { ...metadata, content: 'demo' });
  assert.deepEqual(events().slice(2), ['skills', 'badge', 'list']);
  await until(() => events().includes('disposed') && !fs.existsSync(cwd));
  assert.deepEqual(await worker.call('skills.list'), list);
  assert.equal(events().filter(line => line.startsWith('start:')).length, 2);
  await Promise.all([worker.dispose(), worker.dispose()]);
  assert.equal(events().filter(line => line === 'disposed').length, 2);
});

test('DSH rejects invalid/oversized CSV without evaluating formulas or opening paths', async t => {
  const { worker } = fixture(t);
  for (const text of ['a,"b', '"c"x,d', 'a,b"c', 'a,b\0', 'a.csv', 'https://example.invalid',
    ','.repeat(256), 'a\n'.repeat(2049), 'a,b,c,d,e\n'.repeat(2000)]) {
    await assert.rejects(worker.call('table.read', { text }), { code: 'DSH_INVALID_REQUEST' });
  }
  assert.deepEqual((await worker.call('table.read', { text: '=1+2,003' })).rows, [['=1+2', '003']]);
});

test('DSH cancellation reaches the plugin, bounds pending calls, and disposal rejects active callers', async t => {
  const { worker, events, badge } = fixture(t);
  badge('return new Promise(resolve => signal.addEventListener("abort", () => { note("aborted"); resolve([]) }))');
  const ctrl = new AbortController();
  const request = worker.call('skills.list', {}, ctrl.signal);
  await until(() => events().includes('list'));
  ctrl.abort();
  await assert.rejects(request, { name: 'AbortError', code: 'ABORT_ERR' });
  await until(() => events().includes('aborted'));
  const pending = Array.from({ length: 8 }, () => assert.rejects(worker.call('skills.list'), { code: 'DSH_DISPOSED' }));
  await assert.rejects(worker.call('skills.list'), { code: 'DSH_BUSY' });
  await Promise.all([worker.dispose(), ...pending]);
  assert.ok(events().includes('disposed'));
});

test('DSH timeout and worker crash allow a new clean worker to start', async t => {
  const { worker, badge } = fixture(t, { timeoutMs: 2000 });
  badge('return new Promise(() => {})');
  await assert.rejects(worker.call('skills.list'), { code: 'DSH_TIMEOUT' });
  badge('process.exit(1)');
  await assert.rejects(worker.call('skills.list'), { code: 'DSH_FAILED' });
  badge();
  assert.equal((await worker.call('skills.list'))[0].name, 'dsh-badge');
});

test('DSH rejects an external plugin junction or a mismatched package without disclosing its path', async t => {
  const { worker, moduleDir, root } = fixture(t);
  const dir = moduleDir('dsh-skill-badge');
  const other = path.join(root, 'other');
  fs.renameSync(dir, other);
  fs.symlinkSync(other, dir, process.platform === 'win32' ? 'junction' : 'dir');
  const rejected = { code: 'DSH_UNAVAILABLE', message: 'DSH_UNAVAILABLE' };
  await assert.rejects(worker.call('skills.list'), rejected);
  fs.unlinkSync(dir);
  fs.renameSync(other, dir);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"other","version":"0.3.0"}');
  await assert.rejects(worker.call('skills.list'), rejected);
});
