const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const publication = read('components/panels/plugin-publication-ux.js');
const catalog = read('components/panels/panels-capability-plugins.js');

const localKey = { keyId: 'device-key', fingerprint: 'a'.repeat(64) };
const registered = { ...localKey, status: 'active', signerKind: 'device' };
const account = { publisherId: 'account-1', publisherName: '<Author>', orgId: 'team',
  keys: [registered], capabilities: { deviceSigning: true, cloudSigning: false } };

async function submitCopy({ application = false, template = 'app', proof = 'trusted', fail = false, archiveCalls,
  lookup, probe = {}, sourcePluginId, baseVersionId } = {}) {
  const handlers = {}, notices = [], button = { disabled: false, textContent: '' };
  const draft = { template, name: 'Fixture', version: '1.0.0', sourcePluginId, baseVersionId,
    ...(archiveCalls ? { sharedMedia: { 'shared-media/clip.mp4': { size: 10, sha256: '1'.repeat(64) } } } : {}) };
  const control = { addEventListener() {} };
  const layer = { hidden: false, querySelectorAll: () => [], querySelector(selector) {
    if (selector === '#capPublishDo') return button;
    if (selector === 'input[name="capAudience"]:checked') return { value: 'organization' };
    if (['#capPublishAppCategory', '#capAudienceSearch', '#capAudienceUnitSearch'].includes(selector)) return null;
    return control;
  } };
  // The production stale-dialog check requires the same live button identity.
  button.addEventListener = (_type, fn) => { handlers.submit = fn; };
  const api = { personalPlugin: async () => ({ plugin: { localDraft: draft, checksum: 'published-version' } }),
    taskStorageKey: () => probe.scope || 'current', pluginPublisherIdentity: lookup,
    pluginAudienceCandidates: async () => ({}),
    personalPluginPublisherIdentity: async () => ({ identity: localKey }),
    signPersonalPluginDraft: async (_draft, keyId, scope, base) => {
      assert.equal(keyId, 'device-key');
      probe.signed = { keyId, scope, base };
      return {};
    }, publishPersonalPlugin: async (...args) => {
      probe.upload = args;
      if (fail) throw Error();
      return { message: '插件已上传企业隔离区，管理员审核发布后按所选范围可用', preview: { signature: { state: proof } } };
    } };
  const window = archiveCalls ? { soduWorkAPI: { personalPlugins: { publishArchive: async (...args) => {
    archiveCalls.push(args);
    return { preview: { signature: { state: proof } } };
  } } } } : {};
  require('node:vm').runInNewContext(publication, { window });
  await window.SoduWorkPluginPublication.openPersonalPublish({ pluginId: 'fixture' }, {
    openModal: (_title, _sub, html) => { probe.html = html; return layer; },
    closeModal() {}, say: text => notices.push(text), refresh() {},
    errorText: (_error, fallback) => fallback,
  }, { api, application, load: async () => {} });
  if (handlers.submit) await handlers.submit.call(button);
  probe.disabled = button.disabled;
  return notices.at(-1);
}

test('review displays the authenticated account and full device key match while keeping the original revision', async () => {
  const probe = {}, requests = [];
  await submitCopy({ template: 'method', sourcePluginId: 'source', probe, lookup: async (...args) => {
    requests.push(args);
    return { ...account, baseVersionId: 'published' };
  } });
  assert.deepEqual(requests, [['source', 'current'], ['source', 'current']]);
  assert.match(probe.html, /&lt;Author&gt;.*本机公钥已登记/);
  assert.deepEqual(probe.signed, { keyId: localKey.keyId, scope: 'current', base: 'published' });
  assert.equal(probe.upload.at(-1), 'published');
});

test('new devices can submit for registration and never adopt a cloud or another device’s key', async () => {
  for (const keys of [[], [{ ...registered, signerKind: 'cloud' }], [{ ...registered, keyId: 'other' }]]) {
    const probe = {};
    await submitCopy({ probe, lookup: async () => ({ ...account, keys }) });
    assert.match(probe.html, /本机公钥未登记/);
    assert.equal(probe.signed.keyId, localKey.keyId);
    assert.ok(probe.upload);
  }
  const legacy = {};
  await submitCopy({ probe: legacy, lookup: async () => null });
  assert.doesNotMatch(legacy.html, /capPublisherStatus/);
  assert.ok(legacy.upload);
});

test('a revoked device or a mismatch beyond the displayed fingerprint prefix blocks both upload paths', async () => {
  for (const [key, warning] of [
    [{ ...registered, status: 'revoked' }, /本机公钥已撤销/],
    [{ ...registered, fingerprint: 'a'.repeat(63) + 'b' }, /本机公钥与登记指纹不符/],
  ]) {
    for (const archiveCalls of [undefined, []]) {
      const probe = {};
      await submitCopy({ probe, archiveCalls, lookup: async () => ({ ...account, keys: [key] }) });
      assert.match(probe.html, warning);
      assert.equal(probe.disabled, true);
      assert.equal(probe.signed, undefined);
      assert.equal(probe.upload, undefined);
      assert.ok(!archiveCalls?.length);
    }
  }
});

test('shared media uses the draft revision before the dialog revision and ignores revisions without a source', async () => {
  for (const [sourcePluginId, baseVersionId, expected] of [
    ['source', 'original', 'original'], ['source', undefined, 'published'], [undefined, 'irrelevant', undefined],
  ]) {
    const archiveCalls = [];
    await submitCopy({ sourcePluginId, baseVersionId, archiveCalls,
      lookup: async () => ({ ...account, baseVersionId: expected || 'published' }) });
    assert.equal(archiveCalls[0][1].baseVersionId, expected);
    assert.equal(archiveCalls[0][1].publisherKeyId, localKey.keyId);
  }
});

test('a newer source stops review before signing or uploading shared media', async () => {
  for (const archiveCalls of [undefined, []]) {
    for (const baseVersionId of [undefined, 'older-draft']) {
      const probe = {};
      let calls = 0;
      const notice = await submitCopy({ probe, archiveCalls, sourcePluginId: 'source', baseVersionId,
        lookup: async () => ({ ...account, baseVersionId: ++calls === 1 ? 'published' : 'concurrent' }) });
      assert.match(notice, /原版本已变化/);
      assert.equal(probe.signed, undefined);
      assert.equal(probe.upload, undefined);
      assert.ok(!archiveCalls?.length);
    }
  }
});

test('an account change or late revocation cannot authorize a pending review', async () => {
  for (const phase of ['open', 'submit', 'revoked', 'account']) {
    const probe = {};
    let calls = 0;
    await submitCopy({ probe, lookup: async () => {
      calls++;
      if (phase === 'open' || (phase === 'submit' && calls === 2)) probe.scope = 'changed';
      if (phase === 'revoked' && calls === 2) return { ...account, keys: [{ ...registered, status: 'revoked' }] };
      if (phase === 'account' && calls === 2) return { ...account, publisherId: 'different' };
      return account;
    } });
    if (phase === 'open') assert.equal(probe.html, undefined);
    assert.equal(probe.signed, undefined);
    assert.equal(probe.upload, undefined);
  }
});

test('application review copy replaces generic server plugin text including identity and failure paths', async () => {
  assert.match(await submitCopy(), /^应用已提交审核/);
  assert.match(await submitCopy({ template: 'skill', application: true }), /^应用已提交审核/);
  assert.match(await submitCopy({ proof: 'unknown-key' }), /^应用已签名并提交审核/);
  assert.equal(await submitCopy({ fail: true }), '应用没有提交成功');
  assert.match(await submitCopy({ template: 'skill' }), /^插件已上传企业隔离区/);
  assert.match(await submitCopy({ template: 'skill', proof: 'unknown-key' }), /^插件已签名并进入隔离区/);
});

test('an application with shared media submits its immutable version through the native archive publisher', async () => {
  const archiveCalls = [];
  assert.match(await submitCopy({ application: true, archiveCalls }), /^应用已提交审核/);
  assert.deepEqual(JSON.parse(JSON.stringify(archiveCalls)), [['fixture', {
    checksum: 'published-version', visibility: 'organization', userIds: [], orgUnitIds: [], publisherKeyId: 'device-key',
  }]]);
});

test('an obsolete detail view or account cannot open a review dialog with the previous audience', async () => {
  const window = {};
  require('node:vm').runInNewContext(publication, { window });
  for (const changed of ['scope', 'dialog']) {
    let scope = 'old', canOpen = true;
    const api = {
      taskStorageKey: () => scope,
      personalPlugin: async () => ({ plugin: { localDraft: { name: 'Old', version: '1.0.0' } } }),
      pluginAudienceCandidates: async () => ({}),
      personalPluginPublisherIdentity: async () => {
        if (changed === 'scope') scope = 'new';
        else canOpen = false;
        return { identity: {} };
      },
    };
    await window.SoduWorkPluginPublication.openPersonalPublish({ pluginId: 'fixture' }, {
      openModal: () => assert.fail('stale dialog opened'),
    }, { api, canOpen: () => canOpen });
  }
});

test('personal receipts require the current key and version and select the newest server record', () => {
  const window = {};
  require('node:vm').runInNewContext(publication, { window });
  const find = window.SoduWorkPluginPublication.personalSubmission;
  const item = { personal: true, key: 'example', version: '2.0.0' };
  const current = { key: 'example', version: '2.0.0', createdAt: 20, trustState: 'quarantined' };
  const rows = [{ key: 'other', version: '2.0.0', createdAt: 99 },
    { key: 'example', version: '1.0.0', createdAt: 98 },
    { ...current, createdAt: 10 }, current];
  assert.equal(find(item, rows), current);
  const original = { ...current, pluginId: 'original', createdAt: 1 };
  assert.equal(find({ ...item, sourcePluginId: 'original' }, [...rows, original]), original);
  assert.equal(find({ ...item, sourcePluginId: 'another' }, [original]), null);
  assert.equal(find({ ...item, personal: false }, rows), null);
  assert.equal(find({ ...item, key: '' }, rows), null);
  assert.equal(find({ ...item, version: '3.0.0' }, rows), null);
});

function ordered(source, first, second) {
  assert.ok(source.indexOf(first) >= 0, `missing ${first}`);
  assert.ok(source.indexOf(second) > source.indexOf(first), `${first} must load before ${second}`);
}

test('publication lifecycle owns submission, review recovery and enterprise upload', () => {
  assert.match(publication, /function submissionStrip\(rows, trustName\)/);
  assert.match(publication, /function openSubmission\(item, ctx, options\)/);
  assert.match(publication, /function openPersonalPublish\(item, ctx, options\)/);
  assert.match(publication, /发布身份待登记/);
  assert.match(publication, /打开个人插件继续改进/);
  assert.match(publication, /提交审核/);
  assert.doesNotMatch(catalog, /const \[detailResult, peopleResult, publisherResult\]/);
});

test('enterprise upload keeps the detail visible while prerequisites load', () => {
  assert.match(catalog, /this\.textContent = '正在准备…'/);
  assert.doesNotMatch(catalog, /ctx\.closeModal\(\); await openPersonalPublish/);
  assert.match(catalog, /this\.disabled = false; this\.textContent = label/);
});

test('publication module remains ahead of the catalog shell in both renderers', () => {
  for (const page of ['index.html', 'desk.html']) {
    const html = read(page);
    ordered(html, 'plugin-publication-ux.js', '<script src="components/panels/panels-capability-plugins.js"');
  }
});
