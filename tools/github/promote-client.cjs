'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { openAsBlob } = require('node:fs');
const path = require('node:path');
const execFile = require('node:util').promisify(require('node:child_process').execFile);
const contract = require('../ci/release-artifacts.cjs');
const { connection, matches } = require('../ci/publish-client.cjs');
const { publicRoutes } = require('../ci/verify-client-publication.cjs');
const { verifyDownload } = require('../ci/release-transfer.cjs');
const { validateManifest, newer } = require('../../client/main/client-update-contract.js');
const trust = require('../../client/update-trust.json');

async function inventory(root, ctx) {
  const items = [];
  for (const shard of ['windows', 'macos-arm64', 'macos-x64', 'linux']) {
    const folder = path.join(root, ['client', ctx.version, ctx.target, shard, ctx.runId].join('-'));
    const r = await contract.read(path.join(folder, 'client-packages.json'));
    const check = r.acceptance;
    assert.ok(r.shard === shard && r.version === ctx.version && r.repository === ctx.repository &&
      r.commit === ctx.sha && r.runId === ctx.runId && r.artifactLabel === ctx.target &&
      r.defaultHubUrl === ctx.origin && check.ok === true && check.defaultHubUrl === ctx.origin &&
      check.sourceCommit === ctx.sha && String(check.pipelineId) === (r.draftRunId || ctx.runId), 'Package identity mismatch');
    const expected = shard.startsWith('macos-') ? contract.expected('macos').filter(a => a.arch === shard.slice(6)) : contract.expected(shard);
    assert.deepEqual(check.artifacts.map(a => a.name).sort(), expected.map(a => a.name).sort());
    for (const item of expected) {
      const file = path.join(folder, item.name);
      const bytes = await contract.fingerprint(file);
      const accepted = check.artifacts.find(a => a.name === item.name);
      assert.equal(bytes.size, accepted.size);
      assert.equal(bytes.sha256, accepted.sha256);
      assert.ok(r.artifacts.some(a => a.name === item.name && a.sha256 === bytes.sha256 && a.size === bytes.size));
      items.push({ ...item, ...bytes, file });
    }
  }
  return items;
}

async function publish(ctx, items, connect = connection) {
  const remote = await connect();
  assert.equal(remote.url, ctx.origin);
  const catalog = (await remote.request('/api/v1/admin/client-releases')).releases;
  const stable = catalog.filter(r => r.channel === 'stable');
  const ids = [];
  let baseline;
  if (ctx.target === 'stage') {
    const old = stable.filter(r => r.enabled && r.version === ctx.previous && r.platform === 'darwin' &&
      r.arch === 'arm64' && r.artifactName.endsWith('.dmg'));
    assert.equal(old.length, 1, 'Cannot identify the live stage upgrade baseline');
    baseline = { id: old[0].id, sha256: old[0].sha256, size: old[0].artifactSize, version: ctx.previous };
  }
  for (const item of items) {
    const candidates = stable.filter(r => r.platform === item.platform && r.arch === item.arch &&
      r.version === ctx.version && r.artifactName === item.name);
    assert.ok(candidates.length <= 1, 'Ambiguous stable installer');
    let row = candidates[0];
    if (!row) {
      const form = new FormData();
      form.set('channel', 'stable');
      form.set('installer', await openAsBlob(item.file), item.name);
      const res = await fetch(remote.url + '/api/v1/admin/client-releases/upload', { method: 'POST',
        headers: { Authorization: 'Bearer ' + remote.token }, body: form, redirect: 'error',
        signal: AbortSignal.timeout(20 * 60000) });
      assert.ok(res.ok, 'Hub upload failed: ' + res.status);
      row = (await res.json()).release;
    }
    assert.ok(matches(row, item, ctx, 'stable') && Object.hasOwn(trust.keys, row.keyId) && !row.mandatory, 'Conflicting stable install record');
    ids.push(row.id);
  }
  for (const [index, id] of ids.entries()) {
    const reply = await remote.request('/api/v1/admin/client-releases/' + encodeURIComponent(id), 'PATCH', { enabled: true });
    assert.ok(matches(reply.release, items[index], ctx, 'stable') && reply.release.enabled);
  }
  return baseline;
}

async function json(url, headers) {
  const res = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(60000) });
  assert.ok(res.ok, 'Hub verification failed: ' + res.status);
  return res.json();
}

function probeIdentity(credential) {
  if (typeof credential === 'string' && credential.length) return credential;
  assert.ok(credential && /^[A-Za-z0-9][A-Za-z0-9._:-]{2,63}$/.test(credential.device || '') &&
    typeof credential.key === 'string' && credential.key.length >= 32 && credential.key.length <= 256,
  'Expected an activated probe device and enrollment key');
  return credential.device;
}

async function deviceSession(origin, credential) {
  probeIdentity(credential);
  if (typeof credential === 'string') return credential;
  const response = await fetch(origin + '/api/v1/clients/enroll', { method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'X-Device-Key': credential.key },
    body: JSON.stringify({ device: credential.device }), signal: AbortSignal.timeout(60000) });
  assert.ok(response.ok, 'Probe enrollment failed: ' + response.status);
  const result = await response.json();
  assert.ok(result.activationRequired === false && typeof result.session === 'string' && result.session.length,
    'Release probe device must already be activated');
  return result.session;
}

async function probe(ctx, item, devices, trustedKeys = trust) {
  const info = await json(ctx.origin + publicRoutes(item)[0]);
  const data = item.platform === 'linux' ? info.formats[item.format] :
    item.platform === 'darwin' ? info.arches[item.arch] : info;
  assert.ok(info.available && info.version === ctx.version && data.sha256 === item.sha256 &&
    data.size === item.size && (data.artifactFilename || data.filename) === item.name);
  const query = new URLSearchParams({ platform: item.platform, arch: item.arch, channel: 'stable' });
  if (item.platform === 'linux') query.set('format', item.format);
  const check = (version, token) => {
    query.set('current', version);
    return json(ctx.origin + '/api/v1/client-updates/check?' + query, { Authorization: 'Device ' + token });
  };
  await verifyDownload(ctx.origin + publicRoutes(item)[1], item);
  const session = await deviceSession(ctx.origin, devices.old);
  const old = await check(ctx.previous, session);
  assert.ok(old.hasUpdate && !old.manualInstallRequired);
  const m = validateManifest(old.manifest, trustedKeys, item.platform);
  assert.ok(m.version === ctx.version && m.arch === item.arch && m.channel === 'stable' &&
    m.artifact.name === item.name && m.artifact.sha256 === item.sha256 && m.artifact.size === item.size);
  await verifyDownload(ctx.origin + m.artifact.url, item, { fetcher: (url, options) =>
    fetch(url, { ...options, headers: { Authorization: 'Device ' + session } }) });
  assert.equal((await check(ctx.version, await deviceSession(ctx.origin, devices.current))).hasUpdate, false);
  return { name: item.name, id: m.releaseId, sha256: item.sha256, size: item.size, version: ctx.version };
}

async function main() {
  const e = process.env;
  const ctx = { version: e.VERSION, previous: e.PREVIOUS, sha: e.PACKAGE_SOURCE_COMMIT || e.GITHUB_SHA, workflowSha: e.GITHUB_SHA, repository: e.GITHUB_REPOSITORY,
    runId: e.ACCEPTED_RUN_ID || e.GITHUB_RUN_ID, target: e.TARGET, origin: new URL(e.SODUWORK_RELEASE_HUB_URL).origin };
  assert.ok(e.CI_COMMIT_REF_PROTECTED === 'true' && ['stage','aws','intranet'].includes(ctx.target));
  assert.ok(ctx.origin.startsWith('https://') && ctx.origin === e.SODUWORK_RELEASE_HUB_URL.replace(/\/$/, ''));
  assert.equal(ctx.version, require('../../client/package.json').version);
  assert.ok(newer(ctx.version, ctx.previous));
  const items = await inventory('accepted', ctx);
  let probes;
  try { probes = JSON.parse(e.SODUWORK_UPDATE_PROBES); }
  catch { throw new Error('Configure valid CLIENT_UPDATE_PROBES JSON for this environment'); }
  const identities = new Set();
  for (const i of items) {
    const pair = probes[[i.platform, i.arch, i.format].join('-')];
    for (const credential of [pair?.old, pair?.current]) {
      const id = probeIdentity(credential);
      assert.ok(!identities.has(id), 'Configure separate update probe devices');
      identities.add(id);
      if (typeof credential !== 'string') await deviceSession(ctx.origin, credential);
    }
    const live = await json(ctx.origin + publicRoutes(i)[0]);
    assert.ok(live.available && [ctx.previous, ctx.version].includes(live.version), 'Unexpected live version');
  }
  let baseline;
  if (e.SITE_PUBLISHER) {
    // Site-owned offline operators implement the same verified inventory contract.
    assert.ok(path.isAbsolute(e.SITE_PUBLISHER));
    await contract.write('release-evidence/promotion-input.json', { ...ctx, items: items.map(i => ({ ...i, file: path.resolve(i.file) })) });
    const out = await execFile(e.SITE_PUBLISHER, [path.resolve('release-evidence/promotion-input.json')],
      { timeout: 45 * 60000 }).catch(() => { throw new Error('Site publisher failed; check its private operator log'); });
    const receipt = JSON.parse(out.stdout);
    assert.equal(receipt.ok, true);
    baseline = receipt.baseline;
  } else {
    baseline = await publish(ctx, items);
  }
  const releases = [];
  for (const item of items) releases.push(await probe(ctx, item, probes[[item.platform, item.arch, item.format].join('-')]));
  await contract.write('release-evidence/publication.json', { ...ctx, releases, baseline });
}
module.exports = { inventory, probe, publish, deviceSession };
if (require.main === module) main().catch(err => { console.error(err.code || err.name, err.message.split('\n')[0]); process.exitCode = 1; });
