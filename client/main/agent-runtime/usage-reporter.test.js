'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createUsageReporter } = require('./usage-reporter');

test('quota crossing notifies the client immediately after durable usage upload', async (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-usage-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));

  let requests = 0;
  let notified = null;
  let activeDevice = null;
  const quota = { enabled: true, limit: 100, used: 106, remaining: 0, exceeded: true };
  const reporter = createUsageReporter({
    app: { getPath: (name) => {
      assert.equal(name, 'userData');
      return userData;
    } },
    identityOf: async (_app, hub = 'https://hub.example', clientId = activeDevice) => {
      assert.equal(hub, 'https://hub.example');
      assert.equal(clientId, 'soduwork-device');
      activeDevice = clientId;
      return { hub, clientId, session: 'short-session' };
    },
    fetchImpl: async (url, options) => {
      requests += 1;
      assert.equal(url, 'https://hub.example/api/v1/usage/events');
      assert.equal(options.headers.Authorization, 'Device short-session');
      const payload = JSON.parse(options.body);
      assert.equal(payload.usage.total, 10);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, quota }),
      };
    },
    onQuotaExceeded: (detail) => { notified = detail; },
  });

  reporter.observe({
    usageIdentity: { hub: 'https://hub.example', clientId: 'soduwork-device' },
    sessionId: 'chat-1',
    adapterId: 'pi',
    model: 'model-1',
  }, {
    messages: [{ role: 'assistant', done: true, usage: {
      input: 4, output: 6, totalTokens: 10,
    } }],
  });

  reporter.observe({
    usageIdentity: { hub: 'https://hub.example', clientId: 'soduwork-device' },
    sessionId: 'chat-1',
    adapterId: 'pi',
    model: 'model-1',
  }, {
    messages: [{ role: 'assistant', done: true, usage: {
      input: 4, output: 6, totalTokens: 10,
    } }],
  });

  await reporter.flush();
  assert.equal(requests, 1);
  assert.deepEqual(notified, {
    hub: 'https://hub.example',
    clientId: 'soduwork-device',
    quota,
  });

  await reporter.flush();
  assert.equal(requests, 1, 'a successful upload must leave no retry row');
});

test('late quota receipts preserve settled accounting across account changes and token renewal', async (t) => {
  const { scope } = require('../conversation/runtime-segments');
  const temporaryRoot = fs.realpathSync(os.tmpdir());
  const identity = (uid, hub = 'https://hub.example', lifetime = 3600) => {
    const now = Math.floor(Date.now() / 1000);
    const claims = { typ: 'device', uid, cid: 'quota-device', iat: now - 10, exp: now + lifetime };
    return { hub, clientId: claims.cid,
      session: Buffer.from(JSON.stringify(claims)).toString('base64url') + '.' + 'a'.repeat(64) };
  };
  for (const example of [
    { name: 'different account', next: identity('another'), notify: false },
    { name: 'different Hub', next: identity('owner', 'https://another.example'), notify: false },
    { name: 'renewed same account', next: identity('owner', undefined, 7200), notify: true },
    { name: 'current identity unavailable', next: null, notify: false },
  ]) {
    const userData = fs.mkdtempSync(path.join(temporaryRoot, 'soduwork-quota-notify-'));
    t.after(() => {
      assert.equal(path.dirname(fs.realpathSync(userData)), temporaryRoot);
      fs.rmSync(userData, { recursive: true, force: true });
    });
    const original = identity('owner');
    let active = original, requests = 0, notifications = 0;
    const reporter = createUsageReporter({ app: { getPath: () => userData },
      identityOf: async (_app, hub) => hub ? original : active,
      fetchImpl: async () => {
        requests++;
        active = example.next;
        return { ok: true, text: async () => JSON.stringify({ ok: true,
          quota: { enabled: true, exceeded: true, remaining: 0 } }) };
      },
      onQuotaExceeded: () => notifications++,
    });
    reporter.observe({ usageIdentity: { ...original, accountScope: scope(original) },
      sessionId: 'settled-quota', adapterId: 'pi' },
    { messages: [{ role: 'assistant', done: true, usage: { totalTokens: 10 } }] });
    await reporter.flush();
    assert.equal(notifications, Number(example.notify), example.name);
    await reporter.flush();
    assert.equal(requests, 1, example.name + ': accepted accounting must not retry');
  }
});

test('chat usage never looks up titles or includes content in the queue or report', async t => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-usage-title-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const lookup = t.mock.method(require('../conversation/titles'), 'decorate',
    () => ({ title: 'private renamed conversation' }));
  const history = t.mock.fn(() => ({ title: 'private first message' }));
  const payloads = [];
  const identity = { hub: 'https://hub.example', clientId: 'soduwork-device' };
  const reporter = createUsageReporter({
    app: { getPath: () => userData },
    identityOf: async () => identity,
    fetchImpl: async (_url, request) => {
      payloads.push(JSON.parse(request.body));
      return { ok: true, text: async () => '{"ok":true}' };
    },
  });
  reporter.observe({ usageIdentity: identity, sessionId: 'chat-2', adapterId: 'pi', historyRow: history,
    cwd: '/private-usage-sentinel/work' }, {
    messages: [{ role: 'user', text: 'private-usage-sentinel prompt' },
      { role: 'assistant', text: 'private-usage-sentinel reply', done: true, usage: { totalTokens: 10 } }],
  });
  await reporter.persist();
  const pending = fs.readFileSync(path.join(userData, 'usage-outbox.json'), 'utf8');
  assert.doesNotMatch(pending, /sourceTitle|private-usage-sentinel/);
  await reporter.flush();
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(history.mock.callCount(), 0);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].usage.total, 10);
  assert.equal(payloads[0].idempotencyKey, 'chat-2');
  assert.doesNotMatch(JSON.stringify(payloads), /sourceTitle|private-usage-sentinel/);
});

test('older offline chat checkpoints retry only their accounting fields and keep their original counters', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-legacy-usage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'usage-outbox.json');
  const identity = { hub: 'https://hub.example', clientId: 'soduwork-device' };
  const usage = { total: 18, input: 11, output: 7, costKnown: true, costUsd: '0.000001500000' };
  const original = { idempotencyKey: 'original-chat', sourceType: 'chat', sourceId: 'original-chat',
    conversationId: 'original-chat', occurredAt: '2026-01-01T00:00:00.000Z', model: 'managed-model',
    quotaUsageToken: 'fixture-usage-token', usage };
  const row = { ...identity, ownershipVersion: 1, payload: { ...original, sourceTitle: 'private title',
    messages: [{ text: 'original reply' }], cwd: '/private/path', usage: { ...usage, prompt: 'original question' } } };
  fs.writeFileSync(file, JSON.stringify({ v: 1, generation: 2, rows: { pending: row } }));

  const sent = [];
  const options = { app: { getPath: () => root }, identityOf: async () => identity,
    fetchImpl: async (_url, request) => {
      sent.push(JSON.parse(request.body));
      const ok = sent.length > 1;
      return { ok, status: ok ? 200 : 503, text: async () => JSON.stringify({ ok }) };
    } };
  await createUsageReporter(options).flush();
  assert.ok(JSON.parse(fs.readFileSync(file)).rows.pending);
  await createUsageReporter(options).flush();
  assert.deepEqual(sent, [original, original]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).rows, {});
});
