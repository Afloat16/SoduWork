'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPluginStore, cloneConfig, validateId } = require('./desktop-plugins/state.cjs');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-plugin-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'preferences.json');
}
const state = () => ({ enabled: false, config: { tags: ['示例', 0, null], options: { limit: 1 } } });

test('desktop plugin preferences persist independent copies and skip unchanged writes', t => {
  const file = fixture(t);
  const store = createPluginStore(file);
  assert.equal(store.warning, '');
  assert.equal(store.get('plugin'), undefined);
  assert.equal(store.remove('plugin'), false);
  assert.equal(fs.existsSync(file), false);
  const input = state();
  assert.equal(store.set('plugin', input), true);
  input.config.tags.push('changed');
  store.get('plugin').config.options.limit = 5;
  assert.deepEqual(store.get('plugin'), state());
  const write = t.mock.method(fs, 'writeFileSync');
  assert.equal(store.set('plugin', state()), false);
  assert.equal(write.mock.callCount(), 0);
  write.mock.restore();
  const reopened = createPluginStore(file);
  assert.deepEqual(reopened.get('plugin'), state());
  reopened.set('plugin.two', { enabled: true, config: {} });
  assert.equal(reopened.remove('plugin'), true);
  assert.equal(createPluginStore(file).get('plugin'), undefined);
  assert.equal(createPluginStore(file).get('plugin.two').enabled, true);
});

test('in-memory stores stay separate and do not accept relative file paths', () => {
  assert.throws(() => createPluginStore('local.json'), /absolute/);
  const store = createPluginStore();
  store.set('sample', state());
  assert.equal(createPluginStore().get('sample'), undefined);
  assert.deepEqual(store.get('sample'), state());
  assert.throws(() => store.set('sample', { enabled: 1, config: {} }));
  let called = false;
  assert.throws(() => store.set('sample', { enabled: true, get config() { called = true; return {}; } }));
  assert.equal(called, false);
  assert.deepEqual(store.get('sample'), state());
});

test('only bounded plain JSON is accepted without executing getters or serializers', () => {
  for (const id of ['../outside', 'constructor', 'prototype', '__proto__', '', null]) {
    assert.throws(() => validateId(id));
  }
  let called = false;
  const cycle = {};
  cycle.self = cycle;
  const config = Object.create(null);
  config.ok = true;
  assert.deepEqual(cloneConfig(config), { ok: true });
  for (const invalid of [
    null, [], new Date(), { x: Infinity }, { x: 2n }, { x: undefined }, { x: new Array(3) },
    { get value() { called = true; } }, { toJSON() { called = true; } }, cycle,
    JSON.parse('{"nested":{"__proto__":{"polluted":true}}}'), { nested: [{ constructor: {} }] },
    { text: '文'.repeat(24000) }, { many: Array(4100).fill(0) },
  ]) assert.throws(() => cloneConfig(invalid));
  assert.equal(called, false);
  assert.equal({}.polluted, undefined);
});

test('malformed or newer files stay read-only with a redacted warning', t => {
  const file = fixture(t);
  for (const text of [
    '{"private-marker":', '{"schemaVersion":2,"plugins":{}}',
    '{"schemaVersion":1,"plugins":{"x":{"enabled":true,"config":{"__proto__":{}}}}}',
    '{"schemaVersion":1,"plugins":{},"newField":42}', ' '.repeat(1024 * 1024 + 1),
  ]) {
    fs.writeFileSync(file, text);
    const store = createPluginStore(file);
    assert.ok(store.warning);
    assert.ok(!store.warning.includes('private-marker') && !store.warning.includes(file));
    assert.equal(store.get('x'), undefined);
    assert.throws(() => store.set('x', state()));
    assert.throws(() => store.remove('x'));
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
});

test('failed replacement retains memory and disk state, concurrent edits survive', t => {
  const file = fixture(t);
  const store = createPluginStore(file);
  store.set('sample', state());
  const rename = t.mock.method(fs, 'renameSync', () => { throw Error('write failed'); });
  assert.throws(() => store.remove('sample'), /write failed/);
  rename.mock.restore();
  assert.deepEqual(store.get('sample'), state());
  assert.deepEqual(createPluginStore(file).get('sample'), state());
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  fs.writeFileSync(file, '{"schemaVersion":2}');
  assert.throws(() => store.remove('sample'), /changed on disk/);
  assert.deepEqual(store.get('sample'), state());
  assert.equal(fs.readFileSync(file, 'utf8'), '{"schemaVersion":2}');
});
