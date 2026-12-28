'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readLabels } = require('../main/conversation/desktop-history-labels.cjs');
const policy = require('../main/access-control/policy');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-device-labels-'));
  const app = { getPath(name) { assert.equal(name, 'userData'); return root; } };
  const directory = path.join(root, 'pi-agent', 'sessions', 'fixture');
  fs.mkdirSync(directory, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function archive(id, entries) {
    const file = path.join(directory, id + '.jsonl');
    fs.writeFileSync(file, [{ type: 'session', id }, ...entries].map(entry => JSON.stringify(entry)).join('\n'));
    return { id, adapterId: 'pi', path: file, cwd: root };
  }
  return { root, app, archive };
}
const custom = (id, parentId, customType, data) => ({ type: 'custom', id, parentId, customType, data });

test('legacy Pi and Runner labels are read without discovery, account preferences or runtime launch', async t => {
  const { app, root, archive } = fixture(t);
  const models = require('../main/local-model-store.cjs');
  models.configure({ app, safeStorage: require('./helpers/device-safe-storage-fixture.cjs').createSafeStorage() });
  t.after(() => models.configure(null));
  const reference = models.save({
    providers: [{ id: 'private', name: 'Fixture', baseUrl: 'https://fixture.invalid/v1' }],
    models: [{ providerId: 'private', name: 'glm-api-fixture', label: 'GLM 本地' }],
    keys: { private: 'synthetic-only' },
  }).myModels[0].id;
  const vault = path.join(root, 'local-models.secure.json');
  const before = fs.readFileSync(vault);
  const row = archive('chat-a', [
    { type: 'message', id: 'request', parentId: null, message: { role: 'user', content: 'test' } },
    custom('permission', 'request', 'soduwork.access.policy', policy.create('full', root)),
    custom('model', 'permission', 'soduwork.model.selection', { name: reference }),
    { type: 'message', id: 'done', parentId: 'model', message: { role: 'assistant', model: reference } },
  ]);
  const modelSelection = { name: reference, model: { id: reference, label: 'GLM 本地' } };
  const saved = require('../main/conversation/model-selection');
  for (const adapter of ['opencode', 'codex', 'codex-harness']) saved.preference(app, 'runner-' + adapter).write(reference);
  const unexpected = () => assert.fail('history should never enumerate a directory or write a file');
  const enumeration = t.mock.method(fs, 'readdirSync', unexpected);
  const directoryRead = t.mock.method(fs.promises, 'readdir', unexpected);
  const write = t.mock.method(fs, 'writeFileSync', unexpected);
  try {
    assert.deepEqual(await readLabels(app, row), { previewAccessMode: 'full', modelSelection });
    for (const adapter of ['opencode', 'codex', 'codex-harness']) {
      const runner = { id: 'runner-' + adapter, adapterId: adapter, cwd: root };
      assert.deepEqual(await readLabels(app, runner), { modelSelection });
    }
    assert.deepEqual(fs.readFileSync(vault), before);
    for (const mock of [enumeration, directoryRead, write]) assert.equal(mock.mock.callCount(), 0);
  } finally { t.mock.restoreAll(); }
});

test('Pi branch badges retain the selected model and respect a later reduction in access', async t => {
  const { app, root, archive } = fixture(t);
  const row = archive('branched', [
    custom('p1', null, 'soduwork.access.policy', policy.create('full', root)),
    custom('m1', 'p1', 'soduwork.model.selection', { name: 'managed', providerId: 'hub', secret: 'never' }),
    custom('other', 'm1', 'soduwork.model.selection', { name: 'abandoned' }),
    custom('p2', 'other', 'soduwork.access.pending', { ...policy.create('readonly', root), revision: 2 }),
    { id: 'active', type: 'message', parentId: 'm1', message: { role: 'assistant', model: 'wire' } },
  ]);
  assert.deepEqual(await readLabels(app, row), { previewAccessMode: 'readonly',
    modelSelection: { name: 'managed', providerId: 'hub', model: { id: 'managed', label: 'managed' } } });
});

test('an indexed badge needs no archive access and cannot transport policy, vault or execution fields', async t => {
  const { app, root } = fixture(t);
  const fileRead = t.mock.method(fs.promises, 'lstat', () => assert.fail('unexpected metadata read'));
  try {
    const indexed = { modelName: 'model', modelProviderId: 'platform', modelLabel: 'Model', previewAccessMode: 'readonly',
      policy: policy.create('full', root), credentials: 'no', continuationAccess: { mode: 'full' } };
    const row = { id: 'indexed', path: path.join(root, 'pi-agent', 'sessions', 'one.jsonl') };
    assert.deepEqual(await readLabels(app, row, indexed), { previewAccessMode: 'readonly',
      modelSelection: { name: 'model', providerId: 'platform', model: { id: 'model', label: 'Model' } } });
    assert.equal(fileRead.mock.callCount(), 0);
    for (const source of [{ cached: true }, { cloud: true }, { sourceSessionId: 'remote' }, { deleted: true }])
      assert.deepEqual(await readLabels(app, { ...row, ...source }, indexed), {});
  } finally { t.mock.restoreAll(); }
});

test('unsafe, oversized and mismatched archives do not prevent opening history or expose an unrelated label', async t => {
  const { app, root, archive } = fixture(t);
  const row = archive('local', [custom('model', null, 'soduwork.model.selection', { name: 'different' })]);
  assert.deepEqual(await readLabels(app, { ...row, id: 'other' }), {});
  const outside = path.join(root, 'outside.jsonl');
  fs.copyFileSync(row.path, outside);
  assert.deepEqual(await readLabels(app, { ...row, path: outside }), {});
  if (process.platform !== 'win32') {
    const linked = row.path + '.link.jsonl';
    fs.symlinkSync(outside, linked);
    assert.deepEqual(await readLabels(app, { ...row, path: linked }), {});
  }
  fs.appendFileSync(row.path, ' '.repeat(300 * 1024));
  assert.deepEqual(await readLabels(app, row), {});
  assert.deepEqual(await readLabels(app, row, { modelName: 'local:legacy-name' }), {});
  assert.deepEqual(await readLabels(app, row, { modelName: 'fallback' }),
    { modelSelection: { name: 'fallback', model: { id: 'fallback', label: 'fallback' } } });
});

test('slow metadata falls back to indexed labels and the next click shares the same archive read', async t => {
  const { app, archive } = fixture(t);
  const row = archive('slow', []);
  const pi = require('../main/pi-session/archive-history');
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const reads = t.mock.method(pi, 'readSummary', () => waiting);
  const page = { modelName: 'known', modelLabel: 'Known label', modelProviderId: 'archive' };
  const fallback = { modelSelection: { name: 'known', providerId: 'archive', model: { id: 'known', label: 'Known label' } } };
  const pending = [];
  const open = () => readLabels(app, row, page, complete => pending.push(complete));
  try {
    assert.deepEqual(await open(), fallback);
    assert.deepEqual(await open(), fallback);
    assert.equal(pending.length, 2);
    assert.equal(reads.mock.callCount(), 1);
  } finally { release(null); await Promise.all(pending); }
});

test('a stalled archive cannot hold the second label request forever', async t => {
  const { app, archive } = fixture(t);
  const row = archive('stalled', [custom('choice', null, 'soduwork.model.selection', { name: 'recovered' })]);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  let started, pending;
  const reading = new Promise(resolve => { started = resolve; });
  t.mock.method(require('../main/pi-session/archive-history'), 'readSummary', () => {
    started();
    return new Promise(() => {});
  }, { times: 1 });
  const initial = readLabels(app, row, { previewAccessMode: 'readonly' }, done => { pending = done; });
  await reading;
  t.mock.timers.tick(25);
  assert.deepEqual(await initial, { previewAccessMode: 'readonly' });
  assert.ok(pending);
  t.mock.timers.tick(3000);
  assert.deepEqual(await pending, { previewAccessMode: 'readonly' });
  assert.equal((await readLabels(app, row)).modelSelection.name, 'recovered');
});

test('a changed Pi archive invalidates only its own cached badge', async t => {
  const { app, archive } = fixture(t);
  const row = archive('edited', [custom('model', null, 'soduwork.model.selection', { name: 'original' })]);
  const pi = require('../main/pi-session/archive-history');
  const reads = t.mock.method(pi, 'readSummary');
  assert.equal((await readLabels(app, row)).modelSelection.name, 'original');
  assert.equal((await readLabels(app, row)).modelSelection.name, 'original');
  assert.equal(reads.mock.callCount(), 1);
  fs.appendFileSync(row.path, '\n' + JSON.stringify(custom('next', 'model', 'soduwork.model.selection', { name: 'updated' })));
  assert.equal((await readLabels(app, row)).modelSelection.name, 'updated');
  assert.equal(reads.mock.callCount(), 2);
});

test('Runner access is a display mode only, and stale metadata for another runtime is ignored', async t => {
  const { root, app } = fixture(t);
  const id = 'runner-codex', cwd = fs.realpathSync(root);
  const dir = path.join(root, 'runner', 'data', 'local-runs', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    ref: id, cli: 'codex', taskId: 'chat-synthetic', eventDestination: 'local', ws: cwd, state: 'done',
    accessPolicy: policy.create('standard', cwd), nextAccessPolicy: { ...policy.create('readonly', cwd), revision: 2 },
  }));
  assert.deepEqual(await readLabels(app, { id, adapterId: 'codex', cwd }), { previewAccessMode: 'readonly' });
  assert.deepEqual(await readLabels(app, { id, adapterId: 'opencode', cwd }), {});
});
