'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const auth = require('../main/device-auth-request');
const local = require('../main/local-model-store.cjs');
const { identity } = require('./helpers/platform-session-fixture.cjs');
const { list } = require('../main/conversation/available-chat-models.cjs');
const unavailable = { names: [], partial: true };

function owner(t) {
  const login = new AbortController();
  auth.setRequestAdmission(() => ({ signal: login.signal }));
  t.after(() => auth.setRequestAdmission(null));
  return login;
}

test('fresh account chat picker lists display names and reports only a local count', async t => {
  owner(t);
  const account = identity();
  const rows = [
    { own: false, name: 'internal-id', label: 'Chat 4.2', providerName: 'private', config: { foo: 'hidden' } },
    { own: false, name: 'Chat-B' }, { own: false, name: 'Not chat', modality: 'image' },
    { own: false, name: 'Disabled', enabled: false }, { own: false, name: 'Missing', available: false },
    { own: false, name: 'Cannot stream', capabilityProfile: { streaming: { state: 'unsupported' } } },
  ];
  const request = t.mock.method(global, 'fetch', async () => Response.json({ usable: rows }));
  t.mock.method(local, 'publicCatalog', () => ({ usable: [
    { localOnly: true, name: 'private-local' }, { localOnly: true, name: 'gone', unavailable: true },
  ] }));
  assert.deepEqual(await list(account), { names: ['Chat 4.2', 'Chat-B'], partial: false, localCount: 1 });
  const [url, init] = request.mock.calls[0].arguments;
  assert.equal(url, account.hub + '/api/v1/my-models');
  assert.equal(init.headers.Authorization, 'Device ' + account.session);
  assert.equal(init.cache, 'no-store');
  assert.equal(init.redirect, 'error');
  assert.equal(init.credentials, 'omit');
});

test('exclude private, opaque, unsafe and unowned model names even when a Hub lists them as usable', async t => {
  owner(t);
  t.mock.method(global, 'fetch', async () => Response.json({ usable: [
    { own: true, name: 'Private' }, { name: 'Unverified' },
    { own: false, providerId: 'device:xyz', name: 'Local' }, { own: false, name: 'personal-row:abc' },
    { own: false, name: 'local:abc' }, { own: false, name: 'unavailable:alias' },
    { own: false, name: 'host.example' }, { own: false, name: 'https://fixture.invalid' },
    { own: false, name: 'Chat', label: 'sk-fixture' }, { own: false, name: 'Name\n## Heading' },
    { own: false, name: 'Model', label: '模型 A' },
  ] }));
  assert.deepEqual(await list(identity()), { names: ['模型 A'], partial: true, localCount: 0 });
});

test('stale, malformed and failed responses never reuse the last known directory', async t => {
  owner(t);
  const data = { usable: [{ own: false, name: 'Chat' }] };
  const replies = [Response.json(data), Response.json({ ...data, catalogStale: true }), Response.json({}),
    Response.json(data, { status: 403 }), Response.json({ ...data, managedCatalogUnavailable: true })];
  t.mock.method(global, 'fetch', async () => replies.shift());
  t.mock.method(local, '_readRaw', () => { throw Error('local vault failed'); });
  assert.deepEqual(await list(identity()), { names: ['Chat'], partial: true });
  for (let i = replies.length; i > 0; i--) assert.deepEqual(await list(identity()), unavailable);
  assert.equal(replies.length, 0);
});

test('reject unbound identities, cancellation and logout during refresh', async t => {
  const login = owner(t);
  const request = t.mock.method(global, 'fetch', async () => {
    login.abort();
    return Response.json({ usable: [{ own: false, name: 'Wrong owner' }] });
  });
  assert.deepEqual(await list({ ...identity(), session: '' }), unavailable);
  await assert.rejects(list(identity(), AbortSignal.abort()), { name: 'AbortError' });
  assert.deepEqual(await list(identity()), unavailable);
  assert.deepEqual(await list(identity()), unavailable);
  assert.equal(request.mock.callCount(), 1);
});
