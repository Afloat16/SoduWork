'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const capabilities = require('../main/conversation/capabilities');
const { create } = require('../main/conversation/enabled-skill-catalog.cjs');

test('a prefetched policy belongs to one admission and cannot bypass a changed account', async () => {
  const identity = { hub: 'fixture', clientId: 'device', session: 'first' };
  const policy = { ok: true, skills: [], enabled: [] };
  let current = identity, reads = 0;
  const live = create({ identity, identityOf: async () => current, deviceGrants: () => [], openingGrants: [],
    opening: { catalog: { policy }, skillDirs: [], optionalSkillDirs: [], capabilityIds: [] },
    fetchPolicy: async () => { reads++; return policy; } });
  live.prefetch('stopped');
  await live.refresh('next');
  assert.equal(reads, 2);
  live.prefetch('valid');
  await live.refresh('valid');
  assert.equal(reads, 3);
  await live.refresh('valid');
  assert.equal(reads, 4);
  live.prefetch('switch');
  current = { ...identity, session: 'second' };
  await assert.rejects(live.refresh('switch'), /账号/);
});

test('live catalog follows package ownership, revisions, revocation, device grants and account changes', async () => {
  const identity = { hub: 'fixture', clientId: 'device', session: 'first' };
  let current = identity, grants = [], scans = 0;
  let policy = { ok: true, skills: [{ name: 'personal', checksum: 'v1' }], enabled: ['personal'] };
  const catalog = async options => {
    scans++;
    return capabilities.resolve({ ...options, app: undefined, skillDirs: ['/skills/personal', '/skills/hub', '/skills/mcp-tools'],
      deps: { platform: 'linux', env: {}, run: () => ({ status: 1 }) } });
  };
  const opening = await catalog({ policy, deviceGrants: grants });
  const live = create({ identity, identityOf: async () => current, deviceGrants: () => grants,
    skillDirs: () => [], openingGrants: grants, opening, fetchPolicy: async () => policy, resolve: catalog });
  assert.deepEqual((await live.refresh()).skillDirs, ['/skills/personal']);
  assert.equal(scans, 1);
  policy = { ...policy, skills: [...policy.skills, { name: 'hub' }, { name: 'mcp-tools' }],
    enabled: ['hub', 'mcp-tools'] };
  assert.deepEqual((await live.refresh()).skillDirs, ['/skills/hub', '/skills/mcp-tools']);
  assert.equal(live.allowsConnectors(), true);
  policy = { ...policy, enabled: ['personal', 'hub'], revoked: ['hub'] };
  assert.deepEqual((await live.refresh()).skillDirs, ['/skills/personal']);
  assert.equal(live.allowsConnectors(), false);
  policy = { ...policy, skills: [{ name: 'personal', checksum: 'v2' }] };
  await live.refresh();
  grants = ['computer'];
  await live.refresh();
  assert.equal(scans, 5);
  policy = { ok: false, skills: [], enabled: [] };
  assert.deepEqual((await live.refresh()).skillDirs, []);
  current = { ...identity, session: 'second' };
  await assert.rejects(live.refresh, /账号/);
});

test('a catalog outage preserves a known device guide opt-out while keeping the ready integration', async () => {
  const identity = { hub: 'fixture', clientId: 'device', session: 'owner' };
  let policy = { ok: true, skills: [{ name: 'browser-use' }], enabled: [] };
  const dir = '/fixture/browser-use';
  const resolve = options => capabilities.resolve({ ...options, skillDirs: [dir],
    deps: { platform: 'linux', env: { SODUWORK_BROWSER: '/fixture/chrome' },
      read: () => 'fixture', exists: () => true, run: () => ({ status: 0, stdout: process.version }) } });
  const opening = await resolve({ policy, deviceGrants: ['browser'] });
  const live = create({ identity, identityOf: async () => identity, deviceGrants: () => ['browser'],
    skillDirs: () => [dir], openingGrants: ['browser'], opening, fetchPolicy: async () => policy, resolve });
  assert.deepEqual((await live.refresh()).skillDirs, []);
  policy = { ok: false, skills: [], enabled: [] };
  const offline = await live.refresh();
  assert.deepEqual(offline.skillDirs, []);
  assert.ok(offline.capabilityIds.includes('browser'));
  policy = { ok: true, skills: [{ name: 'browser-use' }], enabled: ['browser-use'] };
  assert.deepEqual((await live.refresh()).skillDirs, [dir]);
});

test('a new offline session retains only the last confirmed guide opt-outs for its account, Hub and device', async t => {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-guide-preferences-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root };
  const identity = (uid, cid = 'device', hub = 'https://example.invalid', issued = 1) => ({ hub, clientId: cid,
    session: Buffer.from(JSON.stringify({ uid, cid, typ: 'device', iat: issued })).toString('base64url') + '.fixture' });
  const owner = identity('one'), dir = path.join(root, 'browser-use');
  const fetch = t.mock.method(global, 'fetch', async () => Response.json({
    skills: [{ name: 'browser-use' }, { name: 'private-report' }, { name: 'office' }, { name: 'officecli' }],
    enabled: ['private-report', 'office'], revoked: ['computer-use'],
  }));
  const read = (who, force = true) => capabilities.fetchPolicy(who, 1000, undefined, force, app);
  await read(owner);
  const [file] = fs.readdirSync(root);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, file))), ['browser-use', 'computer-use']);
  fetch.mock.mockImplementation(async () => Response.json({}, { status: 503 }));
  capabilities._policyCache.clear();
  const deps = { platform: 'linux', env: { SODUWORK_BROWSER: '/fixture/chrome' },
    read: () => 'fixture', exists: () => true, run: () => ({ status: 0, stdout: process.version }) };
  const open = who => capabilities.resolve({ app, identity: who, skillDirs: [dir], deps, requested: ['browser'], deviceGrants: ['browser'] });
  const restored = await open(identity('one', 'device', owner.hub, 2));
  assert.deepEqual(restored.capabilityIds, ['browser']);
  assert.deepEqual(restored.skillDirs, []);
  assert.deepEqual(restored.catalog.policy.enabled, []);
  for (const who of [identity('two'), identity('one', 'another-device'), identity('one', 'device', 'https://other.invalid')]) {
    assert.deepEqual((await open(who)).skillDirs, [dir]);
  }
  const live = create({ app, identity: owner, identityOf: async () => owner, requested: ['browser'],
    deviceGrants: () => ['browser'], openingGrants: ['browser'], opening: restored, skillDirs: () => [dir],
    resolve: options => capabilities.resolve({ ...options, deps }) });
  assert.deepEqual((await live.refresh()).skillDirs, []);
  const pending = [];
  fetch.mock.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
  const old = read(owner);
  await new Promise(resolve => setImmediate(resolve));
  const fresh = read(owner);
  await new Promise(resolve => setImmediate(resolve));
  pending[1](Response.json({ skills: [{ name: 'browser-use' }], enabled: ['browser-use'] }));
  await fresh;
  pending[0](Response.json({ skills: [{ name: 'browser-use' }], enabled: [] }));
  await old;
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, file))), []);
  capabilities._policyCache.clear();
  fetch.mock.mockImplementation(async () => { throw Error('offline'); });
  assert.deepEqual((await open(owner)).skillDirs, [dir]);
  assert.deepEqual((await live.refresh()).skillDirs, [dir]);
});
