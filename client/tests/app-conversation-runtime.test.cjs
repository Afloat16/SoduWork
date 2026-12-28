'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const catalog = require('../main/agent-runtime/runtime-catalog');
const preview = require('../main/work-preview');
const { selectRuntime, openOptions, sendInput } = require('../main/app-conversation-runtime.cjs');
const { normalizeRequest } = require('../main/soduwork-app-bridge-contract.cjs');
const { fixture } = require('./fixture/conversation-send-auth.cjs');

const appId = 'plugin:local:reports';
const policy = id => ({ conversationRuntimes: { [appId]: id } });
const registry = { describe: id => ({ id }) };
const pending = (method, adapterId, params = {}) => ({
  appId, pluginId: 'local:reports', method, adapterId, params, assertActive() {},
});

test('application runtime policy is exact, host-owned and defaults to Pi for v1', () => {
  assert.equal(selectRuntime({}, appId), 'pi');
  assert.equal(selectRuntime(policy('dsh'), 'plugin:local:reports-2', registry), 'pi');
  assert.equal(selectRuntime({ conversationRuntimes: Object.create({ [appId]: 'dsh' }) }, appId), 'pi');
  for (const id of ['pi', 'dsh', 'codex', 'qwen']) assert.equal(selectRuntime(policy(id), appId, registry), id);
  for (const id of ['freehand', '', null, 'missing', ['dsh'], { id: 'dsh' }])
    assert.throws(() => selectRuntime(policy(id), appId, registry), { code: 'APP_RUNTIME_UNAVAILABLE' });
  for (const routes of [null, [], 'dsh'])
    assert.throws(() => selectRuntime({ conversationRuntimes: routes }, appId, registry), { code: 'APP_RUNTIME_UNAVAILABLE' });
  assert.throws(() => selectRuntime(policy('dsh'), appId, { describe: () => null }), { code: 'APP_RUNTIME_UNAVAILABLE' });
  assert.throws(() => selectRuntime(policy('dsh'), appId), { code: 'APP_RUNTIME_UNAVAILABLE' });
});

test('only normalized application fields can cross the native open and send boundary', () => {
  const page = normalizeRequest({ id: 'test', method: 'conversation.open', params: {
    title: 'Report', projectId: 'project', adapterId: 'codex', modelName: 'other', accessMode: 'full',
    cwd: 'private', native: { key: 'ignored' }, taskRef: 'other', appRequestId: 'forged',
  } });
  assert.deepEqual(openOptions(pending(page.method, undefined, page.params)), {
    adapterId: 'pi', intent: 'chat', sessionTitle: 'Report', projectId: 'project',
  });
  assert.throws(() => openOptions(pending('conversation.send', 'pi')), /authorize/);
  assert.throws(() => openOptions({ ...pending('conversation.open', 'dsh'),
    assertActive() { throw Error('revoked'); } }), /revoked/);
  const handle = { adapterId: 'dsh' };
  require('../main/pi-session/app-mcp-grant.cjs').bind(handle, null, 'local:reports');
  const send = pending('conversation.send', 'dsh', { text: 'Report', plugins: [{ pluginId: 'other' }] });
  assert.deepEqual(sendInput(send, handle), {
    text: 'Report', options: { source: 'web-app', plugins: [{ pluginId: 'local:reports' }] },
  });
  assert.throws(() => sendInput({ ...send, pluginId: 'other' }, handle), /does not belong/);
  assert.throws(() => sendInput({ ...send, adapterId: 'pi' }, handle), /does not belong/);
});

test('installed IPC pins the app runtime and refuses a different grant on send', async t => {
  const f = await fixture(t, catalog.runtime('dsh'));
  let request = pending('conversation.open', selectRuntime(policy('dsh'), appId, f.bridge.registry), { title: 'Report' });
  t.mock.method(preview, 'appRequestContext', (event, id) => {
    assert.equal(event, f.event);
    if (id !== 'native-id') throw Error('No pending request');
    return request;
  });
  const options = { appRequestId: 'native-id', adapterId: 'freehand', accessMode: 'full',
    chatId: 'other', cwd: 'foreign', modelName: 'denied-model', nativeRelay: true, taskRef: 'other' };
  await assert.rejects(f.openInstalled({ ...options, appRequestId: 'invalid' }), /No pending/);
  const opened = await f.openInstalled(options);
  assert.equal(opened.ok, true, opened.reason);
  const handle = f.bridge.get(opened.ref);
  assert.equal(handle.adapterId, 'dsh');
  assert.notEqual(handle.cwd, 'foreign');
  const send = () => f.handlers.get('pi-session-send')(f.event, opened.ref, 'untrusted', [], options);
  assert.throws(send, /authorize/);
  request = pending('conversation.send', 'pi', { text: 'hello' });
  assert.throws(send, /does not belong/);
  assert.equal(f.runnerDispatches.length, 0);
  assert.equal(f.piSubmissions.length, 0);
});

test('a host-authorized application sends the pending text through the selected Runner', async t => {
  const f = await fixture(t, catalog.runtime('dsh'));
  const { pluginId } = require('../main/personal-plugins').create(f.app, {
    key: 'reports', name: 'Reports', version: '0.1.0', template: 'app',
    description: 'Fixture', instructions: 'Fixture', ui: { contributions: [{ id: 'reports', title: 'Reports',
      slot: 'workspace.navigation', source: { type: 'external', url: 'https://app.example.test/work',
        bridge: { version: 1, capabilities: ['conversation.open', 'conversation.send'] } } }] },
  }).plugin;
  const appId = 'plugin:' + pluginId;
  const config = { conversationRuntimes: { [appId]: 'dsh' } };
  t.mock.method(preview, 'appContextFor', () => ({ pluginId, pageUrl: 'https://app.example.test/work' }));
  t.mock.method(preview, 'appRequestContext', (_event, method) => ({
    appId, pluginId, method, params: { text: 'Authorized text' }, assertActive() {},
    adapterId: selectRuntime(config, appId, f.bridge.registry),
  }));
  const opened = await f.openInstalled({ appRequestId: 'conversation.open' });
  assert.equal(opened.ok, true, opened.reason);
  const reply = await f.send(f.bridge.get(opened.ref), 'renderer text', f.event,
    { appRequestId: 'conversation.send', taskId: 'foreign', plugins: [{ pluginId: 'foreign' }] });
  assert.equal(reply.ok, true, reply.reason);
  assert.deepEqual(f.turns, [{ adapter: 'dsh', text: 'Authorized text' }]);
});
