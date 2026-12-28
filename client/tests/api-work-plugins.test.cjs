'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');

function runtime() {
  const values = new Map(), calls = [], events = [];
  let answer = async () => new Response('{"ok":true}');
  const window = { __SODUWORK_TEST_HUB_CONFIG__: { allowSwitch: true },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } },
    dispatchEvent(event) { events.push(event.type); window.lastEvent = event; },
    SoduWorkLocalLibraryAPI: { install(api) { assert.equal(typeof api.pluginCatalog, 'function'); } },
  };
  const context = vm.createContext({ window, User: { id: 'plugin-fixture' }, navigator: { platform: 'test' },
    localStorage: { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) },
    fetch: (url, options) => { calls.push({ url, options }); return answer(url, options); },
    URL, URLSearchParams, Response, AbortController, FormData, console: { log() {}, error() {} },
    setTimeout: () => 0, clearTimeout() {},
  });
  // Load physical production scripts separately: concatenated source-contract
  // fixtures cannot prove that the shared renderer global is registered in time.
  for (const file of ['core/api-work-plugins.js', 'api.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  }
  return { window, api: window.SoduWorkAPI, calls, events, answer: value => { answer = value; } };
}

test('both renderers load the plugin factory before constructing the shared API object', () => {
  for (const file of ['desk.html', 'index.html']) {
    const html = fs.readFileSync(path.join(root, file), 'utf8');
    const scripts = [...html.matchAll(/<script\b[^>]*src="([^"]+)"/g)].map(match => match[1]);
    assert.ok(scripts.indexOf('core/api-work-plugins.js') >= 0);
    assert.ok(scripts.indexOf('core/api-work-plugins.js') < scripts.indexOf('api.js'));
  }
  const { window, api } = runtime();
  for (const name of ['SoduWorkAPI', 'SoduWorkAPI', 'SoduWorkAPI']) assert.equal(window[name], api);
  const replacement = async () => ({ items: [] });
  window.SoduWorkAPI.pluginCatalog = replacement;
  assert.equal(api.pluginCatalog, replacement, 'existing caller patches still affect the one public object');
});

test('plugin methods read the current native bridge and task queue after initialization', async () => {
  const { window, api, calls } = runtime();
  window.soduWorkAPI = { personalPlugins: { get: async id => ({ id, version: 'first' }) } };
  assert.equal((await api.personalPlugin('local:one')).version, 'first');
  window.soduWorkAPI = { personalPlugins: { get: async id => ({ id, version: 'replacement' }) } };
  assert.equal((await api.personalPlugin('local:one')).version, 'replacement');
  const queued = [];
  window.NativeChat = { enqueueTask: async (id, options) => { queued.push({ id, options }); return { ok: true }; } };
  await api.startTaskPlugin('task-1', { instruction: 'do the work', execution: { agentKind: 'local:pi' } });
  assert.equal(calls.length, 0);
  assert.equal(queued[0].options.reuseConversation, false);
  assert.equal(queued[0].options.executionContext.strategy, 'workflow');
  await api.startTaskPlugin('task-1', { resumeFromRunId: 'run-1' });
  assert.equal(calls.length, 1, 'resuming continues through the shared Hub transport');
});

test('enterprise drafts pin their fetched source version before editing, including frozen media results', async () => {
  const f = runtime();
  const snapshot = { pluginId: 'source', versionId: 'original', draft: { sourcePluginId: 'source' } };
  f.answer(async () => Response.json(snapshot));
  const ordinary = await f.api.enterprisePluginDraft('source');
  assert.equal(ordinary.draft.baseVersionId, 'original');
  assert.match(f.calls[0].url, /\/plugins\/source\/draft$/);
  await assert.rejects(f.api.enterprisePluginDraft('other'), /版本已变化/);

  const media = Object.freeze({ ...snapshot, draft: Object.freeze({ ...snapshot.draft,
    template: 'app', sharedMedia: { video: {} } }) });
  f.answer(async () => Response.json(media));
  let hydrated = media;
  f.window.soduWorkAPI = { personalPlugins: { editMedia: async (pluginId, versionId) => {
    assert.equal(pluginId, 'source');
    assert.equal(versionId, 'original');
    return hydrated;
  } } };
  assert.equal((await f.api.enterprisePluginDraft('source')).draft.baseVersionId, 'original');
  assert.equal(media.draft.baseVersionId, undefined);
  hydrated = { ...media, versionId: 'concurrent' };
  await assert.rejects(f.api.enterprisePluginDraft('source'), /版本已变化/);
  hydrated = { ...media, draft: { ...media.draft, sourcePluginId: 'other' } };
  await assert.rejects(f.api.enterprisePluginDraft('source'), /版本已变化/);
  f.window.soduWorkAPI.personalPlugins.editMedia = async () => {
    f.api.setHubEnvironment('development', 'http://127.0.0.1:34567');
    return media;
  };
  await assert.rejects(f.api.enterprisePluginDraft('source'), error => error.code === 'STALE_TASK_SCOPE');
});

test('publisher enrollment lookup is scoped to the current session and optional source', async () => {
  const f = runtime();
  const profile = { publisherId: 'account', orgId: 'team', keys: [] };
  f.answer(async () => Response.json(profile));
  assert.deepEqual(structuredClone(await f.api.pluginPublisherIdentity('original:1/2')), profile);
  assert.match(f.calls[0].url, /\/plugins\/publisher-identity\?sourcePluginId=original%3A1%2F2$/);
  assert.equal(f.calls[0].options.cache, 'no-store');
  assert.equal(f.calls[0].options.body, undefined);
  f.answer(async () => new Response('', { status: 404 }));
  assert.equal(await f.api.pluginPublisherIdentity(), null);
  assert.match(f.calls[1].url, /\/plugins\/publisher-identity$/);
  f.answer(async () => new Response('', { status: 403 }));
  await assert.rejects(f.api.pluginPublisherIdentity(), error => error.status === 403);
  const scope = f.api.taskStorageKey('ops');
  let finish;
  f.answer(() => new Promise(resolve => { finish = resolve; }));
  const pending = f.api.pluginPublisherIdentity('source', scope);
  f.api.setHubEnvironment('development', 'http://127.0.0.1:34567');
  finish(Response.json(profile));
  await assert.rejects(pending, error => error.code === 'STALE_TASK_SCOPE');
  await assert.rejects(f.api.pluginPublisherIdentity('source', scope), error => error.code === 'STALE_TASK_SCOPE');
  assert.equal(f.calls.length, 4);
});

test('both review requests pin the original revision outside the signed draft only for derived plugins', async () => {
  for (const [sourcePluginId, original, expected] of [
    ['source', 'edited-from', 'edited-from'], ['source', undefined, 'at-open'], [undefined, 'unrelated', undefined],
  ]) {
    const f = runtime();
    const draft = { key: 'example', sourcePluginId, baseVersionId: original };
    const publisher = { keyId: 'device', publicKey: 'public' };
    f.window.soduWorkAPI = { personalPlugins: {
      publisherIdentity: async () => assert.fail('must sign with the previewed key'),
      signPayload: async () => ({ publisher, signature: { keyId: 'device', signature: 'signed' } }),
    } };
    const scope = f.api.taskStorageKey('ops');
    const signed = await f.api.signPersonalPluginDraft(draft, publisher.keyId, scope, 'at-open');
    await f.api.publishPersonalPlugin(draft, 'organization', [], [], signed.signature, signed.identity, scope, 'at-open');
    assert.equal(f.calls.length, 2);
    for (const call of f.calls) {
      const body = JSON.parse(call.options.body);
      assert.equal(body.baseVersionId, expected);
      assert.equal(body.draft.sourcePluginId, sourcePluginId);
      assert.ok(!('baseVersionId' in body.draft));
    }
    assert.equal(draft.baseVersionId, original);
  }
});

test('review uploads only the public key returned with the signature, never a cached fingerprint', async () => {
  const f = runtime();
  const draft = { key: 'replacement-device', version: '1.0.1', sourcePluginId: 'original' };
  const publisher = { keyId: 'new-device', publicKey: 'current-public-key' };
  const signature = { keyId: publisher.keyId, signature: 'current-signature' };
  const stale = { ...publisher, publicKey: 'old-public-key', fingerprint: 'old-fingerprint' };
  f.window.soduWorkAPI = { personalPlugins: {
    publisherIdentity: async () => ({ identity: stale }),
    signPayload: async payload => {
      assert.equal(payload.keyId, publisher.keyId);
      return { publisher, signature };
    },
  } };
  f.answer(async () => Response.json({ payload: { keyId: publisher.keyId } }));
  const signed = await f.api.signPersonalPluginDraft(draft);
  assert.deepEqual(signed.identity, publisher);
  await f.api.publishPersonalPlugin(draft, 'organization', [], [], signed.signature,
    { ...signed.identity, fingerprint: stale.fingerprint, createdAt: 'yesterday' });
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1].url, /plugins\/personal-publish$/);
  const body = JSON.parse(f.calls[1].options.body);
  assert.deepEqual(body.publisher, publisher);
  assert.deepEqual(body.signature, signature);
  assert.deepEqual(body.draft, draft);
  await assert.rejects(f.api.publishPersonalPlugin(draft, 'organization', [], [], signature,
    { ...publisher, keyId: 'other' }), /不一致/);
  assert.equal(f.calls.length, 2);
});

test('switching Hub while reading the publisher or signing cannot send the draft to a different account', async () => {
  for (const phase of ['identity', 'signature']) {
    const f = runtime();
    const publisher = { keyId: 'device', publicKey: 'public' };
    const switchHub = () => f.api.setHubEnvironment('development', 'http://127.0.0.1:34567');
    f.window.soduWorkAPI = { personalPlugins: {
      publisherIdentity: async () => {
        if (phase === 'identity') switchHub();
        return { identity: publisher };
      },
      signPayload: async () => {
        switchHub();
        return { publisher, signature: { keyId: publisher.keyId, signature: 'signed' } };
      },
    } };
    await assert.rejects(f.api.signPersonalPluginDraft({ key: 'private-draft' }), e => e.code === 'STALE_TASK_SCOPE');
    assert.equal(f.calls.length, phase === 'identity' ? 0 : 1);
  }
});

test('a plugin mutation cannot publish invalidation after the shared Hub scope changes', async () => {
  const f = runtime();
  let finish;
  f.answer(() => new Promise(resolve => { finish = resolve; }));
  const pending = f.api.setEnterprisePluginInstalled('plugin-1', true, 'version-1', {});
  f.api.setHubEnvironment('development', 'http://127.0.0.1:34567');
  finish(new Response('{"ok":true}'));
  await assert.rejects(pending, error => error.code === 'STALE_TASK_SCOPE');
  assert.equal(f.events.includes('soduwork:plugins-changed'), false);
});

test('only confirmed personal deletion publishes removal of a composer reference', async () => {
  const { window, api, events } = runtime();
  window.soduWorkAPI = { personalPlugins: { remove: async () => ({ ok: false }) } };
  await api.deletePersonalPlugin('local:one');
  assert.equal(events.length, 0);
  window.soduWorkAPI.personalPlugins.remove = async () => { throw Error('offline'); };
  await assert.rejects(api.deletePersonalPlugin('local:one'), /offline/);
  assert.equal(events.length, 0);
  window.soduWorkAPI.personalPlugins.remove = async () => ({ ok: true });
  await api.deletePersonalPlugin('local:one');
  assert.equal(window.lastEvent.type, 'soduwork:plugins-changed');
  assert.equal(window.lastEvent.detail.pluginId, 'local:one');
  assert.equal(window.lastEvent.detail.removed, true);
});

test('a personal deletion completed after a Hub switch cannot remove current composer references', async () => {
  const f = runtime();
  let finish;
  f.window.soduWorkAPI = { personalPlugins: { remove: () => new Promise(resolve => { finish = resolve; }) } };
  const pending = f.api.deletePersonalPlugin('local:one');
  f.api.setHubEnvironment('development', 'http://127.0.0.1:34567');
  finish({ ok: true });
  await assert.rejects(pending, error => error.code === 'STALE_TASK_SCOPE');
  assert.equal(f.events.includes('soduwork:plugins-changed'), false);
});

test('catalog completeness distinguishes an empty local library from unavailable local data', async () => {
  const window = { soduWorkAPI: { personalPlugins: {} } };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'core/api-work-plugins.js'), 'utf8'), { window });
  const api = window.SoduWorkPluginAPI.create({ jfetch: async () => ({ items: [] }),
    taskStorageKey: () => 'scope', registrationEpoch: () => 1, mark() {}, markFromError() {},
    registrationBoundaryError: () => false });
  assert.equal((await api.pluginCatalog()).personalComplete, false);
  window.soduWorkAPI.personalPlugins.list = async () => ({ ok: true, items: [] });
  assert.equal((await api.pluginCatalog()).personalComplete, true);
  window.soduWorkAPI.personalPlugins.list = async () => { throw Error('IPC unavailable'); };
  assert.equal((await api.pluginCatalog()).personalComplete, false);
  window.soduWorkAPI.personalPlugins.list = async () => ({ ok: false, items: [] });
  assert.equal((await api.pluginCatalog()).personalComplete, false);
  window.soduWorkAPI.personalPlugins.list = async () => ({ ok: true });
  assert.equal((await api.pluginCatalog()).personalComplete, false);
});
