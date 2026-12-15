'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { publish } = require('./promote-client.cjs');
const keyId = Object.keys(require('../../client/update-trust.json').keys)[0];
const ctx = { origin: 'https://example.test', target: 'stage', previous: '1.0.0', version: '1.0.1' };
const item = { name: 'SoduWork-1.0.1-Setup.exe', platform: 'win32', arch: 'x64', size: 2000000, sha256: 'a'.repeat(64) };
const candidate = { ...item, id: 'new', artifactName: item.name, artifactSize: item.size,
  version: ctx.version, keyId, channel: 'stable', enabled: false };
const baseline = { id: 'old', platform: 'darwin', arch: 'arm64', artifactName: 'old.dmg', enabled: true,
  version: ctx.previous, artifactSize: 2000000, sha256: 'b'.repeat(64), channel: 'stable' };

function hub(rows) {
  const activated = [];
  const connect = async () => ({ url: ctx.origin, request: async (route, method) => {
    if (!method) return { releases: rows };
    assert.equal(method, 'PATCH');
    const row = rows.find(r => route.endsWith('/' + r.id));
    activated.push(row.id);
    return { release: { ...row, enabled: true } };
  } });
  return { connect, activated };
}
test('an idempotent retry uses the accepted row and retains the real stage baseline', async () => {
  const { connect, activated } = hub([baseline, { ...candidate, enabled: true }]);
  assert.deepEqual(await publish(ctx, [item], connect), {
    id: baseline.id, sha256: baseline.sha256, size: baseline.artifactSize, version: baseline.version });
  assert.deepEqual(activated, ['new']);
});
test('a digest conflict, unknown signing key or absent upgrade baseline prevents activation', async () => {
  for (const rows of [[baseline, { ...candidate, sha256: 'c'.repeat(64) }],
    [baseline, { ...candidate, keyId: 'unknown' }], [candidate]]) {
    const { connect, activated } = hub(rows);
    await assert.rejects(publish(ctx, [item], connect));
    assert.deepEqual(activated, []);
  }
});

test('a Windows probe checks the actual installer name, signed bytes and separate same-version device', async t => {
  const crypto = require('node:crypto');
  const { canonicalBytes } = require('../../client/main/client-update-contract.js');
  const { probe } = require('./promote-client.cjs');
  const keys = crypto.generateKeyPairSync('ed25519');
  const trusted = { keys: { fixture: Buffer.from(keys.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64') } };
  const bytes = Buffer.alloc(item.size);
  const file = { ...item, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  const id = crypto.randomUUID();
  const manifest = { schema: 1, version: ctx.version, channel: 'stable', platform: file.platform, arch: file.arch,
    keyId: 'fixture', releaseId: id, artifact: { name: file.name, size: file.size, sha256: file.sha256,
      url: '/api/v1/client-updates/artifacts/' + id } };
  manifest.signature = crypto.sign(null, canonicalBytes(manifest), keys.privateKey).toString('base64');
  const checked = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const route = new URL(url);
    if (route.pathname.endsWith('/info')) return Response.json({ available: true, version: ctx.version,
      filename: 'SoduWork-Setup.exe', artifactFilename: file.name, size: file.size, sha256: file.sha256 });
    if (route.pathname.endsWith('/check')) {
      const current = route.searchParams.get('current');
      checked.push([current, options.headers.Authorization]);
      return Response.json(current === ctx.version ? { hasUpdate: false } : { hasUpdate: true, manifest });
    }
    assert.ok([manifest.artifact.url, '/api/v1/download/client'].includes(route.pathname));
    return new Response(bytes);
  });
  assert.equal((await probe(ctx, file, { old: 'older-device', current: 'current-device' }, trusted)).id, id);
  assert.deepEqual(checked, [[ctx.previous, 'Device older-device'], [ctx.version, 'Device current-device']]);
});

test('only an activated probe can renew a device session', async t => {
  const { deviceSession } = require('./promote-client.cjs');
  const input = { device: 'fixture-probe', key: 'x'.repeat(32) };
  let activated = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, ctx.origin + '/api/v1/clients/enroll');
    assert.equal(options.headers['X-Device-Key'], input.key);
    assert.deepEqual(JSON.parse(options.body), { device: input.device });
    return Response.json({ activationRequired: !activated, session: activated ? 'test-session' : null });
  });
  await assert.rejects(deviceSession(ctx.origin, input), /already be activated/);
  activated = true;
  assert.equal(await deviceSession(ctx.origin, input), 'test-session');
});
