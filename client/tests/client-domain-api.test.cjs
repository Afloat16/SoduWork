'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('./renderer-source.cjs'), path = require('node:path'), vm = require('node:vm');
async function fixture(bridge = {}, values = new Map([['soduwork_work_hub_url', 'https://fixture.invalid']])) {
  const requests = [];
  const context = { console, URL, URLSearchParams, AbortController, FormData,
    navigator: {platform: 'test'}, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } },
    dispatchEvent() {}, addEventListener() {},
    localStorage: {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key)},
    soduWorkAPI: {getAppVersion: async () => 'test', getSysInfo: async () => ({}),
      deviceAuthBootstrap: async () => ({ok: true, stored: true, authState: 'active', user: {id: 'alice'},
        clientId: 'desktop', session: 'fixture', expiresIn: 1800}), configureRunner: async () => ({ok: true}), ...bridge},
    fetch: async (url, options) => { requests.push({url, options}); return {ok: true, status: 200,
      text: async () => JSON.stringify(url.endsWith('/client-auth/me')
        ? {user: {id: 'alice'}, quota: {enabled: true, exceeded: false, limit: 1000, used: 10}}
        : url.endsWith('/my-models') && options.method !== 'PUT'
          ? {providers: [{id: 'provider', personal: true}], usable: [], myModels: []}
          : {id: 'project-one', name: 'Saved', revision: 1})}; },
  };
  context.window = context; vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../api.js'), 'utf8'), context);
  await context.SoduWorkAPI.registerClient();
  return {api: context.SoduWorkAPI, context, requests, values};
}
test('a committed project write remains successful when cache invalidation IPC is unavailable', async () => {
  const f = await fixture({clientDomainInvalidate: async () => { throw Error('IPC temporarily unavailable'); }});
  assert.equal((await f.api.saveConversationProject('project-one', {name: 'Saved', revision: 0})).revision, 1);
  assert.equal(f.requests.filter(row => row.options.method === 'PUT').length, 1);
});
test('project GET uses the shared host snapshot without changing its response shape', async () => {
  let calls = 0;
  const f = await fixture({clientDomainRead: async (domain, scope) => {
    calls++; assert.equal(domain, 'conversation-projects'); assert.equal(scope.userId, 'alice');
    return {ok: true, value: {items: [{id: 'project-one', name: 'Saved'}]}};
  }});
  assert.equal((await f.api.conversationProjects()).items[0].id, 'project-one');
  assert.equal(calls, 1); assert.equal(f.requests.length, 0);
});
test('browser callers without the new bridge retain the original HTTP request', async () => {
  const f = await fixture(); await f.api.conversationProjects();
  assert.ok(f.requests.at(-1).url.endsWith('/api/v1/conversation-projects'));
});

test('execution history binds an encoded task and run while retaining legacy pagination', async () => {
  const f = await fixture();
  await f.api.aiSession('task/slash', 0, 'run:a&b c');
  const first = new URL(f.requests.at(-1).url);
  assert.ok(first.pathname.endsWith('/tasks/task%2Fslash/ai-session'));
  assert.equal(first.searchParams.get('ref'), 'run:a&b c');
  assert.equal(first.searchParams.has('since'), false);
  await f.api.aiSession('task/slash', 400, 'run:a&b c');
  const next = new URL(f.requests.at(-1).url);
  assert.equal(next.searchParams.get('since'), '400');
  assert.equal(next.searchParams.get('ref'), 'run:a&b c');
  await f.api.aiSession('task/slash', 400);
  assert.ok(f.requests.at(-1).url.endsWith('/ai-session?since=400'));
  assert.equal(f.requests.at(-1).options.method, undefined);
});
test('model and config reads use shared snapshots and successful writes invalidate their domain', async () => {
  const invalidated = [], reads = [];
  const f = await fixture({clientDomainRead: async domain => {
    reads.push(domain); return {ok: true, value: domain === 'models' ? {providers: [], usable: [], myModels: []} : {theme: 'dark'}};
  }, clientDomainInvalidate: async domain => { invalidated.push(domain); return {ok: true}; }});
  assert.deepEqual(Array.from((await f.api.myModels()).usable), []);
  assert.equal((await f.api.getConfig()).theme, 'dark');
  await f.api.saveMyModels({keys: {}}); await f.api.setAgentModel('pi', 'model');
  await f.api.checkMyModelCapabilities({providerId: 'provider', model: 'model'}); await f.api.syncConfig({theme: 'light'});
  assert.deepEqual(reads, ['models', 'config']);
  assert.deepEqual(invalidated, ['models', 'models', 'models', 'config']);
});

test('config writes send edited public fields and the revision seen by this editor', async () => {
  const f = await fixture({clientDomainRead: async () => ({ok: true, value: {
    theme: 'dark', locale: 'en-US', _configRevision: 'old', _configKeys: ['theme', 'locale']
  }})});
  const taskKey = f.api.taskStorageKey('tasks');
  f.values.set(taskKey, JSON.stringify([{id: 'saved-task'}]));
  const cfg = await f.api.getConfig();
  assert.equal(f.values.get(taskKey), JSON.stringify([{id: 'saved-task'}]));
  assert.deepEqual(Object.keys(cfg).sort(), ['locale', 'theme']);
  const writes = [];
  f.context.fetch = async (_url, opts) => {
    writes.push(JSON.parse(opts.body));
    return {ok: true, status: 200, text: async () => JSON.stringify({
      theme: 'blue', locale: 'en-US', _configRevision: 'next', _configKeys: ['theme', 'locale']
    })};
  };
  assert.equal(await f.api.syncConfig({...cfg, theme: 'blue', obsoleteField: true}), true);
  assert.deepEqual(writes[0], {theme: 'blue', _configRevision: 'old'});
  await f.api.syncConfig({...cfg, theme: 'blue', locale: 'ja-JP'});
  assert.deepEqual(writes[1], {locale: 'ja-JP', _configRevision: 'next'});
  assert.equal(f.values.get(taskKey), JSON.stringify([{id: 'saved-task'}]));
});

test('independent companions sync only when advertised, with and without a config baseline', async () => {
  for (const preload of [false, true]) {
    for (const keys of [undefined, ['theme'], ['theme', 'petStyleId'], ['theme', 'petStyleId', 'petBehavior'],
      ['theme', 'petStyleId', 'petBehavior', 'petAboveFullscreen']]) {
      const base = {theme: 'jade', _configRevision: 'old', _configKeys: keys};
      const f = await fixture({clientDomainRead: async () => ({ok: true, value: base})});
      if (preload) await f.api.getConfig();
      const writes = [];
      f.context.fetch = async (_url, opts) => {
        if (opts.method === 'PUT') writes.push(JSON.parse(opts.body));
        return {ok: true, status: 200, text: async () => JSON.stringify(base)};
      };
      const cfg = {theme: 'ruby', petStyleId: 'red-panda', petAboveFullscreen: false,
        petBehavior: {enabled: true, click: false, idle: true, idleMinutes: 5, follow: 'fixed'}};
      assert.equal(await f.api.syncConfig(cfg), true);
      const expected = {theme: 'ruby'};
      if (keys?.includes('petStyleId')) expected.petStyleId = 'red-panda';
      if (keys?.includes('petBehavior')) expected.petBehavior = cfg.petBehavior;
      assert.equal('petAboveFullscreen' in writes[0], false, 'never send the retired fullscreen opt-out');
      if (preload) expected._configRevision = 'old';
      assert.deepEqual(writes, [expected]);
      assert.equal(cfg.petStyleId, 'red-panda');
      assert.equal(cfg.petAboveFullscreen, false);
    }
  }
});

test('a stale editor preserves independent edits and exposes the conflicting Hub preference', async () => {
  const f = await fixture({clientDomainRead: async () => ({ok: true, value: {
    theme: 'dark', locale: 'en-US', _configRevision: 'old', _configKeys: ['theme', 'locale']
  }})});
  await f.api.getConfig();
  const current = {theme: 'green', locale: 'en-US', _configRevision: 'new', _configKeys: ['theme', 'locale']};
  let writes = 0;
  f.context.fetch = async (_url, opts) => {
    if (opts.method === 'PUT') {
      writes++;
      return {ok: false, status: 409, text: async () => JSON.stringify({detail: 'stale'})};
    }
    return {ok: true, status: 200, text: async () => JSON.stringify(current)};
  };
  const result = await f.api.syncConfig({theme: 'blue', locale: 'ja-JP'});
  assert.equal(writes, 1);
  assert.equal(result.conflict, true);
  assert.deepEqual([...result.conflictingKeys], ['theme']);
  assert.deepEqual(JSON.parse(JSON.stringify(result.current)), {theme: 'green'});
  for (const theme of ['dark', 'green']) {
    const merged = await f.api.syncConfig({theme, locale: 'ja-JP'});
    assert.deepEqual([...merged.conflictingKeys], []);
    assert.deepEqual({...merged.current}, {theme: 'green'});
  }
  // A later edit can invalidate the response in the store while the conflict GET is pending.
  // Until accepted, even a follow-up write must still use the previous baseline.
  const versions = [];
  f.context.fetch = async (_url, opts) => {
    if (opts.method === 'PUT') {
      versions.push(JSON.parse(opts.body));
      return {ok: false, status: 409, text: async () => JSON.stringify({detail: 'stale'})};
    }
    return {ok: true, status: 200, text: async () => JSON.stringify(current)};
  };
  await f.api.syncConfig({theme: 'dark', locale: 'ko-KR'});
  assert.deepEqual(versions[0], {locale: 'ko-KR', _configRevision: 'old'});
  result.accept({theme: 'green', locale: 'ja-JP'});
  await f.api.syncConfig({theme: 'green', locale: 'ja-JP'});
  assert.deepEqual(versions[1], {locale: 'ja-JP', _configRevision: 'new'});
});

for (const readFirst of [true, false]) test('a late config read keeps the acknowledged revision, read first=' + readFirst, async () => {
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const base = {theme: 'dark', _configRevision: 'one', _configKeys: ['theme']};
  let loads = 0;
  const f = await fixture({clientDomainRead: async () => {
    if (loads++) { entered(); await new Promise(resolve => { release = resolve; }); }
    return {ok: true, value: base};
  }});
  await f.api.getConfig();
  let finishWrite;
  const writes = [];
  f.context.fetch = async (_url, opts) => {
    const patch = JSON.parse(opts.body);
    writes.push(patch);
    if (writes.length === 1) await new Promise(resolve => { finishWrite = resolve; });
    return {ok: true, status: 200, text: async () => JSON.stringify({...base, theme: patch.theme, _configRevision: 'two'})};
  };
  let late = readFirst && f.api.getConfig();
  if (readFirst) await started;
  const save = f.api.syncConfig({theme: 'green'});
  await new Promise(resolve => setImmediate(resolve));
  if (!readFirst) { late = f.api.getConfig(); await started; }
  finishWrite();
  await save;
  release();
  await late;
  await f.api.syncConfig({theme: 'blue'});
  assert.deepEqual(writes[1], {theme: 'blue', _configRevision: 'two'});
});
test('a history preview can verify a Hub choice even when the shared snapshot still lists it', async () => {
  const f = await fixture({clientDomainRead: async () => ({ok: true, value: {
    providers: [], usable: [{name: 'previous-model', label: 'Old label'}],
  }})});
  assert.equal((await f.api.myModels()).usable[0].name, 'previous-model');
  const current = await f.api.myModels({refreshManaged: true});
  assert.deepEqual(Array.from(current.usable), []);
  assert.equal(current.managedCatalogUnavailable, false);
  assert.equal(f.requests.length, 1);
  assert.ok(f.requests[0].url.endsWith('/my-models'));
  assert.equal(f.requests[0].options.cache, 'no-store');
});
test('a successful manual model retry clears native backoff for the next ordinary read', async t => {
  const { create } = require('../main/client-domain-cache.cjs');
  const identity = { hub: '', clientId: 'desktop',
    session: Buffer.from(JSON.stringify({ typ: 'device', uid: 'alice', cid: 'desktop', ver: 1 })).toString('base64url') + '.fixture' };
  const catalog = { providers: [], usable: [{ name: 'company-model' }], myModels: [] };
  let available = false, nativeReads = 0, recoveries = 0, scheduled = 0;
  const cache = create({ identityOf: async () => identity,
    discovery: { register: () => () => {}, confirmed: () => false },
    now: () => 1000, setTimeout: () => { scheduled++; return {}; }, clearTimeout() {},
    fetch: async () => {
      nativeReads++;
      return available ? Response.json(catalog) : Response.json({}, { status: 503 });
    } });
  t.after(() => cache.close());
  const f = await fixture({
    clientDomainRead: async (domain, scope) => {
      try { return { ok: true, value: await cache.read(domain, scope) }; }
      catch (error) { return { ok: false, status: error.status, code: error.code }; }
    },
    clientDomainRecoverModels: async scope => { recoveries++; await cache.recoverModelFailure(scope); },
  });
  identity.hub = f.api.hubBase();
  await assert.rejects(f.api.myModels(), { status: 503 });
  available = true;
  f.context.fetch = async () => ({ ok: true, status: 200, text: async () => '{}' });
  await assert.rejects(f.api.myModels({ refreshManaged: true, recoverManagedFailure: true }),
    { code: 'MODEL_CATALOG_INVALID' });
  f.context.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(catalog) });
  assert.equal((await f.api.myModels({ refreshManaged: true })).usable[0].name, 'company-model');
  await assert.rejects(f.api.myModels(), { status: 503 });
  assert.equal(recoveries, 0);
  assert.equal(nativeReads, 1);

  assert.equal((await f.api.myModels({ refreshManaged: true, recoverManagedFailure: true })).usable[0].name, 'company-model');
  assert.equal(recoveries, 1);
  assert.equal(nativeReads, 1);
  assert.equal(scheduled, 1, 'manual recovery neither refreshes the cache nor schedules a change event');
  assert.equal((await f.api.myModels()).usable[0].name, 'company-model');
  assert.equal(nativeReads, 2);
});
test('a saved local alias is resolved by the desktop catalog and stays off Hub requests', async () => {
  const legacy = 'local:private:sample', current = 'local:model-' + 'a'.repeat(32), lookups = [];
  const f = await fixture({ localModels: { get: async reference => {
    lookups.push(reference);
    return { providers: [], usable: [{ name: current }], historyChoiceName: current };
  } } });
  const result = await f.api.myModels({ historyChoice: legacy, localDefaults: false });
  assert.equal(result.historyChoiceName, current);
  assert.deepEqual(lookups, [legacy]);
  assert.ok(f.requests.every(request => !JSON.stringify(request).includes(legacy)));
});

test('offline local catalogs disclose unreadable Hub models without inventing their deletion', async () => {
  const localName = 'local:model-' + 'a'.repeat(32);
  for (const response of [
    { ok: false, status: 503, online: true, body: { detail: 'Unavailable' } },
    { ok: true, value: { ok: false, usable: [{ name: 'invalid-hub-model' }] } },
    { ok: true, value: { providers: [] } },
  ]) {
    const f = await fixture({
      clientDomainRead: async () => response,
      localModels: { get: async () => ({ providers: [{ id: 'private' }],
        usable: [{ name: localName, providerId: 'private', localOnly: true }] }) },
    });
    const result = await f.api.myModels();
    assert.equal(result.managedCatalogUnavailable, true);
    assert.deepEqual(Array.from(result.usable, row => row.name), [localName]);
  }
  const f = await fixture({ clientDomainRead: async () => ({ ok: true,
    value: { providers: [], usable: [], myModels: [] } }) });
  assert.equal((await f.api.myModels()).managedCatalogUnavailable, false);
});

test('model selection can use an independently verified Hub catalog when local models cannot be read', async () => {
  const bridgeError = Error('private local store detail');
  for (const [get, cause] of [
    [async () => { throw bridgeError; }, bridgeError],
    [async () => ({ ok: false })],
    [async () => ({ providers: [{ id: 'unverified' }], usable: {} })],
  ]) {
    let hubReads = 0;
    const f = await fixture({ localModels: { get },
      clientDomainRead: async () => {
        hubReads++;
        return { ok: true, value: { providers: [{ id: 'hub' }], usable: [{ name: 'company-model' }], myModels: [] } };
      } });
    await assert.rejects(f.api.myModels(), error => {
      assert.equal(error.code, 'LOCAL_MODEL_CATALOG_UNAVAILABLE');
      assert.equal(error.message, '本地模型配置无法读取，请检查系统安全存储后重试');
      assert.equal(error.cause, cause);
      assert.equal(Object.prototype.propertyIsEnumerable.call(error, 'cause'), false);
      assert.equal(JSON.stringify(error).includes(bridgeError.message), false);
      return true;
    });
    await assert.rejects(f.api.saveMyModels({ keys: {} }), { code: 'LOCAL_MODEL_CATALOG_UNAVAILABLE' });
    assert.equal(hubReads, 0);
    assert.equal(f.requests.length, 0);

    const result = await f.api.myModels({ forSelection: true });
    assert.equal(result.localCatalogUnavailable, true);
    assert.equal(result.managedCatalogUnavailable, false);
    assert.deepEqual(Array.from(result.providers, row => row.id), ['hub']);
    assert.deepEqual(Array.from(result.usable, row => row.name), ['company-model']);
    assert.equal(hubReads, 1);
  }
});

test('a signed-in model picker overlaps the two local reads before contacting the Hub', async () => {
  const catalog = Promise.withResolvers(), defaults = Promise.withResolvers(), calls = [];
  const f = await fixture({
    localModels: { get: () => { calls.push('local'); return catalog.promise; } },
    localAgentModels: { get: () => { calls.push('defaults'); return defaults.promise; } },
    clientDomainRead: async () => { calls.push('hub'); return { ok: true, value: { providers: [], usable: [] } }; },
  });
  const pending = f.api.myModels({ forSelection: true });
  assert.deepEqual(calls, ['local', 'defaults']);
  defaults.resolve({ ok: true, scopeKey: 'owner', selections: { pi: { modelName: 'local:example' } } });
  await new Promise(setImmediate);
  assert.equal(calls.length, 2);
  catalog.resolve({ providers: [], usable: [{ name: 'local:example' }] });
  assert.equal((await pending).defaultModels.pi, 'local:example');
  assert.deepEqual(calls, ['local', 'defaults', 'hub']);
  calls.length = 0;
  await f.api.myModels({ forSelection: true, localDefaults: false });
  assert.deepEqual(calls, ['local', 'hub']);
});

test('a live selection can check the device rows before the Hub responds without an extra local read', async () => {
  const hub = Promise.withResolvers(), calls = [];
  const f = await fixture({
    localModels: { get: async () => {
      calls.push('read');
      return { providers: [{ id: 'one' }], usable: [{ name: 'local:example', providerId: 'one' }] };
    } },
    clientDomainRead: () => { calls.push('hub'); return hub.promise; },
  });
  const pending = f.api.myModels({ forSelection: true, localDefaults: false,
    onLocalCatalog: catalog => calls.push(catalog.usable[0].providerId) });
  await new Promise(setImmediate);
  assert.deepEqual(calls, ['read', 'device:one', 'hub']);
  hub.resolve({ ok: true, value: { providers: [], usable: [{ name: 'shared' }] } });
  assert.deepEqual(Array.from((await pending).usable, row => row.name), ['local:example', 'shared']);
});

test('a failed device catalog cannot admit a local default or mask a concurrent identity failure', async () => {
  const f = await fixture({
    localModels: { get: async () => ({ ok: false }) },
    localAgentModels: { get: async () => ({ ok: false, code: 'CLIENT_AUTH_REQUIRED' }) },
  });
  await assert.rejects(f.api.myModels({ forSelection: true }), { code: 'CLIENT_AUTH_REQUIRED' });
  assert.equal(f.requests.length, 0);
  f.context.soduWorkAPI.localAgentModels.get = async () => ({
    ok: true, scopeKey: 'owner', selections: { pi: { modelName: 'local:example' } },
  });
  const result = await f.api.myModels({ forSelection: true });
  assert.equal(result.localCatalogUnavailable, true);
  assert.equal(result.defaultModels.pi, undefined);
});

test('model selection keeps usable local and Hub choices when only local Agent defaults fail', async () => {
  const localName = 'local:model-' + 'a'.repeat(32);
  let defaults = { ok: false };
  const f = await fixture({
    localModels: { get: async () => ({ providers: [{ id: 'device-only' }],
      usable: [{ name: localName, providerId: 'device-only' }] }) },
    localAgentModels: { get: async () => defaults },
    clientDomainRead: async () => ({ ok: true, value: { providers: [],
      usable: [{ name: 'company-model' }], defaultModels: { pi: 'company-model' } } }),
  });
  await assert.rejects(f.api.myModels(), { code: 'LOCAL_AGENT_DEFAULTS_UNAVAILABLE' });
  const result = await f.api.myModels({ forSelection: true });
  assert.equal(result.localCatalogUnavailable, false);
  assert.equal(result.localDefaultsUnavailable, true);
  assert.deepEqual(Array.from(result.usable, row => row.name), [localName, 'company-model']);
  assert.equal(result.defaultModels.pi, 'company-model');

  defaults = { ok: true, scopeKey: 'fixture-scope', selections: { pi: null } };
  assert.equal((await f.api.myModels({ forSelection: true })).localDefaultsUnavailable, true);

  const bridgeError = Error('private Agent defaults detail');
  f.context.soduWorkAPI.localAgentModels.get = async () => { throw bridgeError; };
  await assert.rejects(f.api.myModels(), error => {
    assert.equal(error.code, 'LOCAL_AGENT_DEFAULTS_UNAVAILABLE');
    assert.equal(error.cause, bridgeError);
    assert.equal(Object.prototype.propertyIsEnumerable.call(error, 'cause'), false);
    return true;
  });
});

test('model selection surfaces the Hub error when both sources are unavailable', async () => {
  const f = await fixture({ localModels: { get: async () => { throw Error('device vault locked'); } },
    clientDomainRead: async () => ({ ok: false, status: 503, body: { detail: 'Service unavailable' } }) });
  await assert.rejects(f.api.myModels({ forSelection: true }), { status: 503 });
});

test('an invalid Hub model catalog is distinguishable from a successful empty catalog', async () => {
  for (const value of [null, {}, { providers: [] }, { usable: [] },
    { providers: [], usable: [], myModels: {} }]) {
    const f = await fixture({ clientDomainRead: async () => ({ ok: true, value }) });
    await assert.rejects(f.api.myModels(), { code: 'MODEL_CATALOG_INVALID' });
    await assert.rejects(f.api.myModels({ forSelection: true }), { code: 'MODEL_CATALOG_INVALID' });
  }
  const f = await fixture();
  f.context.fetch = async () => ({ ok: true, status: 200, text: async () => '<html>proxy login</html>' });
  await assert.rejects(f.api.myModels({ refreshManaged: true }), { code: 'MODEL_CATALOG_INVALID' });
});

test('model selection does not bypass local identity errors or reuse pending results after another login', async () => {
  const f = await fixture({
    localModels: { get: async () => { throw Object.assign(Error('stale'), { code: 'STALE_TASK_SCOPE' }); } },
    deviceAuthLogin: async () => ({ ok: true, stored: true, authState: 'active', user: { id: 'bob' },
      clientId: 'desktop', session: 'fixture-bob', expiresIn: 1800 }),
  });
  await assert.rejects(f.api.myModels({ forSelection: true }), { code: 'STALE_TASK_SCOPE' });
  f.context.soduWorkAPI.localModels.get = async () => ({ providers: [] });
  f.context.soduWorkAPI.localAgentModels = { get: async () => ({ ok: false, code: 'CLIENT_AUTH_REQUIRED' }) };
  await assert.rejects(f.api.myModels({ forSelection: true }), { code: 'CLIENT_AUTH_REQUIRED' });
  assert.equal(f.requests.length, 0);

  let rejectCatalog;
  f.context.soduWorkAPI.localModels.get = () => new Promise((_resolve, reject) => { rejectCatalog = reject; });
  const read = f.api.myModels({ forSelection: true });
  const stale = assert.rejects(read, { code: 'STALE_TASK_SCOPE' });
  await f.api.clientLogin({ account: 'bob', password: 'fixture-only' });
  rejectCatalog(Error('old local read failed'));
  await stale;
  assert.equal(f.requests.length, 0);
});

test('message cache preserves conditional response shape and leaves pagination requests unchanged', async () => {
  const f = await fixture({clientDomainRead: async domain => {
    assert.equal(domain, 'team-messages-received');
    return {ok: true, value: {ok: true, folder: 'received', items: [{id: 'one'}], revision: 'r1', nextCursor: ''}};
  }});
  const unchanged = await f.api.mateMessages('received', 200, '', 'r1');
  assert.equal(unchanged.notModified, true); assert.equal(unchanged.items.length, 0); assert.equal(unchanged.revision, 'r1');
  assert.equal((await f.api.mateMessages('received', 200, '', 'older')).items[0].id, 'one');
  await f.api.mateMessages('received', 200, 'page-two', 'r1');
  assert.ok(f.requests.at(-1).url.includes('before=page-two')); assert.ok(!f.requests.at(-1).url.includes('ifRevision'));
  await f.api.mateMessages('unknown-folder', 200); assert.ok(f.requests.at(-1).url.includes('folder=unknown-folder'));
});
test('old and mixed Hubs retain the original conditional message HTTP request', async () => {
  const f = await fixture({clientDomainRead: async () => ({ok: false, code: 'DOMAIN_POLL_FALLBACK'})});
  await f.api.mateMessages('sent', 200, '', 'r1');
  assert.ok(f.requests.at(-1).url.endsWith('/team/messages?folder=sent&limit=200&ifRevision=r1'));
});
test('host HTTP failures preserve the renderer error metadata and reachability semantics', async () => {
  const f = await fixture({clientDomainRead: async () => ({ok: false, status: 503, online: true,
    body: {detail: {code: 'SERVICE_BUSY', message: 'Busy', retryable: true, phase: 'read', attemptId: 'fixture'}}})});
  await assert.rejects(f.api.myModels(), error => error.status === 503 && error.code === 'SERVICE_BUSY' &&
    error.message === 'Busy' && error.retryable === true && error.phase === 'read' && error.attemptId === 'fixture');
  assert.equal(f.api.online, true);
});
test('cached quota errors retain their details but refresh account truth, while 401 does not force logout', async () => {
  let result = {ok: false, status: 403, online: true,
    body: {detail: {code: 'TOKEN_QUOTA_EXCEEDED', message: 'Quota exceeded', quota: {exceeded: true}}}};
  const f = await fixture({clientDomainRead: async () => result});
  await assert.rejects(f.api.myModels(), error => error.code === 'TOKEN_QUOTA_EXCEEDED' && error.payload.quota.exceeded);
  assert.equal(f.api.clientAuthSnapshot().user.id, 'alice');
  assert.equal(f.api.clientAuthSnapshot().state, 'active');
  await new Promise(setImmediate);
  assert.equal(f.api.clientAuthSnapshot().quota.exceeded, false);
  assert.equal(f.api.clientAuthSnapshot().quota.limit, 1000);
  assert.equal(f.requests.filter(row => row.url.endsWith('/client-auth/me')).length, 1);
  result = {ok: false, status: 401, online: true, body: {detail: {code: 'SESSION_EXPIRED'}}};
  await assert.rejects(f.api.myModels(), error => error.status === 401 && error.code === 'SESSION_EXPIRED');
  assert.equal(f.api.clientAuthSnapshot().state, 'active'); assert.equal(f.api.clientAuthSnapshot().user.id, 'alice');
});
test('local snapshots and cached errors cannot change offline status while a fresh HTTP response can', async () => {
  let result = {ok: false, online: false, reason: 'offline'};
  const f = await fixture({clientDomainRead: async () => result});
  await assert.rejects(f.api.myModels()); assert.equal(f.api.online, false);
  result = {ok: true, value: {providers: [], usable: [], myModels: [], items: [], revision: 'r1'}};
  await f.api.myModels(); await f.api.getConfig(); await f.api.mateMessages('received', 200);
  await f.api.conversationProjects(); assert.equal(f.api.online, false);
  result = {ok: false, status: 503, body: {detail: 'Cached unavailable'}};
  await f.api.getConfig(); await f.api.mateMessages('received', 200); assert.equal(f.api.online, false);
  result = {ok: true, online: true, value: {providers: [], usable: [], myModels: []}};
  await f.api.myModels(); assert.equal(f.api.online, true);
});


test('notification reconciliation revalidates company access within the shared-cache TTL, including a new renderer', async t => {
  const { create } = require('../main/client-domain-cache.cjs');
  const identity = {hub: 'https://service.soduwork.ai', clientId: 'desktop',
    session: Buffer.from(JSON.stringify({typ: 'device', uid: 'alice', cid: 'desktop', ver: 1})).toString('base64url') + '.fixture'};
  const rows = [
    {id: 'plugin-private', kind: 'plugin_lifecycle', text: 'Former company plugin', recipientId: 'alice'},
    {id: 'coworker-history', kind: 'mate_message', text: 'Keep coworker history', recipientId: 'alice', senderId: 'bob'},
  ].map(row => ({...row, messageId: row.id, status: 'read', createdAt: 100, readAt: 200}));
  for (const reload of [false, true]) {
    let company = 'original', calls = 0, bridgeError;
    const cache = create({identityOf: async () => identity, now: () => 1000,
      discovery: {confirmed: () => true, register: () => () => {}},
      setTimeout: () => ({unref() {}}), clearTimeout() {},
      fetch: async () => { calls++; return new Response(JSON.stringify({ok: true, folder: 'received',
        items: company === 'original' ? rows : [], revision: company, nextCursor: '', unreadCount: 0})); }});
    t.after(() => cache.close());
    const bridge = {clientDomainRead: async (domain, scope) => { try {
      assert.equal(scope.hub, identity.hub); assert.equal(scope.clientId, identity.clientId); assert.equal(scope.userId, 'alice');
      return {ok: true, value: await cache.read(domain, scope)};
    } catch (error) { bridgeError = error; throw error; } }};
    async function renderer(values) {
      const f = await fixture(bridge, values);
      Object.assign(f.context, {TaskSync: require('../core/task-sync.js'),
        document: {getElementById: () => null, querySelectorAll: () => [], documentElement: {setAttribute() {}}}});
      for (const name of ['store-lifecycle.js', 'store.js', 'mate-notice-sync.js'])
        vm.runInContext(fs.readFileSync(path.join(__dirname, '../core', name), 'utf8'), f.context);
      return f;
    }
    let f = await renderer();
    await f.context.MateNoticeSync.refresh('received').catch(error => { throw bridgeError || error; });
    assert.equal(f.context.MateNoticeSync.rows('received').length, 2);
    await f.context.MateNoticeSync.refresh('received'); // Establish the conditional revision in this window.
    company = 'outside'; // Same account/device/Hub, no push or clock advance.
    if (reload) f = await renderer(f.values);
    const before = calls;
    await f.context.MateNoticeSync.refresh('received');
    assert.equal(calls, before + 1, 'an explicit refresh must reach the authenticated inbox');
    const visible = Array.from(f.context.MateNoticeSync.rows('received'));
    assert.deepEqual(visible.map(row => row.serverMessageId), ['coworker-history']);
    assert.equal(visible[0].text, 'Keep coworker history');
  }
});

test('quota domain wake-ups preserve renderer account boundaries and carry no quota snapshot', async () => {
  let changed;
  const f = await fixture({onClientDomainChanged: callback => { changed = callback; }});
  const events = [];
  f.context.dispatchEvent = event => events.push(event);
  const scope = {hub: f.api.hubConfig().hub, clientId: 'desktop', userId: 'alice'};
  for (const other of [{...scope, userId: 'bob'}, {...scope, clientId: 'other-device'},
    {...scope, hub: 'https://other-hub.invalid'}]) changed({domain: 'quota', scope: other});
  assert.equal(events.length, 0);
  changed({domain: 'quota', scope, quota: {exceeded: false, limit: 999999}});
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'soduwork-domain-changed');
  assert.deepEqual(Object.keys(events[0].detail), ['domain']);
  assert.equal(events[0].detail.domain, 'quota');
});

test('a live chat bypasses a transient domain failure once without replaying authentication or catalog errors', async () => {
  for (const [failure, transient] of [
    [{ status: 503 }, true], [{ online: false }, true], [{ networkFailure: true }, true],
    [{ status: 401 }, false], [{ status: 403 }, false], [{ status: 429 }, false], [{ status: 400 }, false],
    [{ code: 'MODEL_CATALOG_INVALID' }, false], [{}, false],
  ]) {
    let recovered = 0;
    const f = await fixture({ clientDomainRead: async () => ({ ok: false, ...failure, body: { detail: 'Unavailable' } }),
      clientDomainRecoverModels: async () => { recovered++; } });
    const pending = f.api.myModels({ forSelection: true, retryManagedRead: true });
    if (transient) {
      assert.equal((await pending).managedCatalogUnavailable, false);
      assert.equal(f.requests.length, 1);
      assert.equal(f.requests[0].options.cache, 'no-store');
      assert.ok(f.requests[0].url.endsWith('/my-models'));
      assert.equal(recovered, 1);
    } else {
      await assert.rejects(pending);
      assert.equal(f.requests.filter(row => row.url.endsWith('/my-models')).length, 0);
      assert.equal(recovered, 0);
    }
  }
});
