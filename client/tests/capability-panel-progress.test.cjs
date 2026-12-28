'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../components/panels/panels-capabilities.js'), 'utf8');

function setup(capabilities, services = {}) {
  const listeners = new Map();
  const context = {
    window: { addEventListener: (name, fn) => listeners.set(name, fn) },
    document: { getElementById: () => null },
    SoduWorkSkillCatalogSync: { runtimeApi: () => ({ capabilities }), runtimeMap: rows => new Map(rows) },
    ...services,
  };
  context.window.SoduWorkSkillCatalogSync = context.SoduWorkSkillCatalogSync;
  vm.runInNewContext(source.replace('  window.openSkillPanel =', `
    window.fixture = {
      refreshRuntime, inventory: () => Array.from(runtimeSkills.keys()),
      load, loadCurrent, setLoader: loader => { loadCurrent = loader; },
      renderEmptySkills(content) { data = { skills: [] }; renderSkills(content); }
    };
    window.openSkillPanel =`), context);
  return { api: context.window.fixture, listeners };
}

test('the panel waits for a bound account before loading skills and connections', async () => {
  let user = null, visible = true, reads = 0, applied = 0, skillReads = 0, skillUpdates = 0;
  const panel = { classList: { contains: () => visible } };
  const { api, listeners } = setup(null, {
    document: { getElementById: id => id === 'capPanel' ? panel : null, querySelector: () => null },
    SoduWorkAPI: {
      clientAuthSnapshot: () => ({ user }),
      capabilityCatalog: async () => { skillReads++; return { skills: [] }; },
      myMcpServers: async () => { reads++; return { personal: [] }; },
    },
    SoduWorkSkillCatalogSync: { create: () => ({ sync() { skillUpdates++; } }) },
    SoduWorkConnectorSelection: { create: () => ({
      flush: async () => true, replace: () => { applied++; },
    }) },
  });
  await api.loadCurrent('skills');
  await api.loadCurrent('connections');
  assert.equal(skillReads, 0);
  assert.equal(reads, 0);
  const auth = listeners.get('soduwork-device-auth');
  auth({ detail: { user: { id: 'event-only' } } });
  assert.equal(skillReads, 0);
  assert.equal(reads, 0);
  user = { id: 'signed-in' };
  auth();
  auth();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  assert.equal(applied, 1);
  assert.equal(skillReads, 1);
  assert.equal(skillUpdates, 1);
  user = null;
  await api.loadCurrent('skills');
  await api.loadCurrent('connections');
  visible = false;
  user = { id: 'next' };
  auth();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1, 'a hidden panel must not load on sign-in');
  assert.equal(skillReads, 1, 'a hidden panel must not load skills on sign-in');
});

test('skills renders a section with a real zero even before the runner replies', () => {
  const { api } = setup();
  const content = { querySelectorAll: () => [] };
  api.renderEmptySkills(content);
  assert.match(content.innerHTML, /可用技能/);
  assert.match(content.innerHTML, /<em>0 项<\/em>/);
});

test('a slow initial runtime response cannot overwrite a newer forced refresh', async () => {
  let finishInitial;
  const { api } = setup(options => options?.force
    ? Promise.resolve([['new', {}]])
    : new Promise(resolve => { finishInitial = resolve; }));
  const initial = api.refreshRuntime(false);
  await api.refreshRuntime(true);
  finishInitial([['old', {}]]);
  await initial;
  assert.deepEqual(Array.from(api.inventory()), ['new']);
});

test('switching scope discards an outstanding runtime response', async () => {
  let finish;
  const { api, listeners } = setup(() => new Promise(resolve => { finish = resolve; }));
  const pending = api.refreshRuntime(true);
  listeners.get('soduwork-data-scope-changed')();
  finish([['old-account', {}]]);
  await pending;
  assert.deepEqual(Array.from(api.inventory()), []);
});

for (const event of ['soduwork:plugins-changed', 'soduwork-plugin-policy', 'soduwork-locale-change']) {
  test(event + ' lets a reopened page load fresh data while an invalidated request is pending', async () => {
    const { api, listeners } = setup();
    const pending = [];
    api.setLoader(() => new Promise(resolve => pending.push(resolve)));
    const old = api.load();
    assert.equal(api.load(), old, 'normal opens coalesce');
    for (let i = 0; i < 100; i++) listeners.get(event)({ type: event });
    assert.equal(pending.length, 1, 'hidden invalidations perform no background fetch');
    const fresh = api.load();
    assert.notEqual(fresh, old);
    assert.equal(pending.length, 2);
    pending[0](); await old;
    assert.equal(api.load(), fresh, 'stale completion cannot clear a newer request');
    pending[1](); await fresh;
  });
}
