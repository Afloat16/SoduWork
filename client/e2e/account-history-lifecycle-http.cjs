// Run: node e2e/account-history-lifecycle-http.cjs
// Real account-sync + worker SQLite store -> loopback FastAPI router -> SQLite.
// No Electron/UI, production configuration, credentials, or user data are used.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { create } = require('../main/conversation/account-sync');
const { createWorker } = require('../main/conversation/account-sync-store');
const { accountScopeKey, fetchWithDeviceAuthRetry } = require('../main/device-auth-request');

const repo = path.resolve(__dirname, '../..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-history-http-'));
const syncs = new Set(), requests = [], checks = [];
let child, connection, hub;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const record = label => { checks.push(label); console.log('PASS ' + label); };

async function startHub() {
  const python = process.env.SODUWORK_TEST_PYTHON || path.join(repo, 'hub-backend/.venv',
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  assert.ok(fs.existsSync(python), 'An isolated backend test Python environment is required');
  // Intentionally allowlist OS essentials: never inherit production DB, proxy,
  // cloud credentials, Python import overrides or application configuration.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|LANG|LC_ALL)$/i.test(key)));
  Object.assign(env, { PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' });
  child = spawn(python, ['-B', path.join(__dirname, 'fixtures/account_history_lifecycle_hub.py'), '--root', root],
    { cwd: root, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  connection = await new Promise((resolve, reject) => {
    let output = '', errors = '';
    const timer = setTimeout(() => reject(Error('Isolated Hub startup timed out: ' + errors)), 30000);
    child.stderr.on('data', part => { errors = (errors + part).slice(-4000); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); reject(Error('Isolated Hub exited during startup: ' + code + ' ' + errors)); });
    child.stdout.on('data', part => {
      output += part;
      const match = output.match(/HISTORY_FIXTURE_READY (\{[^\n]+\})/);
      if (!match) return;
      clearTimeout(timer);
      try { resolve(JSON.parse(match[1])); } catch (_) { reject(Error('Invalid fixture startup response')); }
      output = '';
    });
  });
  hub = 'http://127.0.0.1:' + connection.port;
}

async function http(identity, url, options = {}) {
  const target = new URL(url);
  assert.equal(target.origin, hub, 'Every request must remain on the isolated loopback Hub');
  const response = await fetchWithDeviceAuthRetry(identity, url, options);
  requests.push({ method: options.method || 'GET', path: target.pathname,
    query: Object.fromEntries(target.searchParams), status: response.status });
  return response;
}

function client(name, profile = name) {
  const identity = { ...connection.identities[name], hub };
  const dir = path.join(root, profile);
  fs.mkdirSync(dir, { recursive: true });
  const app = { getPath: () => dir };
  const store = createWorker(path.join(dir, 'account-sync.json'));
  const sync = create({ app, store, identityOf: async () => identity, localIdentityOf: () => identity,
    fetch: http, realtime: false });
  syncs.add(sync);
  const scope = JSON.stringify([hub, accountScopeKey(identity), identity.clientId]);
  return { sync, store, identity, scope, async close() { await sync.close(); syncs.delete(sync); } };
}

async function main() {
  await startHub();
  const source = client('source'), second = client('second');
  const initial = await source.sync.history(); // No caller-supplied limit or options.
  assert.equal(initial.ok, true, 'Default history() must pass the real FastAPI query validator');
  assert.equal(initial.chats.length, 1);
  const id = initial.chats[0].id;
  assert.equal(id, 'legacy-http-contract');
  assert.equal(initial.chats[0].sourceSessionId, 'native-http-contract');
  assert.deepEqual(requests[0], { method: 'GET', path: '/api/v1/account-conversations',
    query: { after: '0', limit: '100' }, status: 200 });
  // Negative control proves this is the real bounded query contract, not a
  // fixture accepting the old incompatible client limit of 200.
  const invalid = await http(source.identity, hub + '/api/v1/account-conversations?limit=200');
  assert.equal(invalid.status, 422); await invalid.body.cancel();
  record('default history() sends limit=100 and returns HTTP 200; limit=200 is rejected');

  // Exercise the retired endpoint directly without enabling local uploads.
  async function rejectUpload() {
    const response = await http(source.identity, hub + '/api/v1/account-conversations/sync', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceSessionId: 'native-http-contract', messages: [] }),
    });
    assert.equal(response.status, 410);
    assert.equal((await response.json()).detail.code, 'LOCAL_CONVERSATION_SYNC_DISABLED');
  }
  await rejectUpload();
  for (const other of [second, client('stranger')]) {
    const directory = await other.sync.history({ force: true });
    assert.equal(directory.ok, true);
    assert.deepEqual(directory.chats, []);
    assert.deepEqual(directory.lifecycle, []);
    for (const suffix of ['source', 'messages', 'lifecycle']) {
      const response = await http(other.identity, hub + '/api/v1/account-conversations/' + id + '/' + suffix,
        suffix === 'lifecycle' ? { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'archive', expectedRevision: initial.chats[0].revision }) } : {});
      assert.ok([403, 404].includes(response.status), 'Other devices must not access ' + suffix);
      await response.body.cancel();
    }
  }
  record('Neither a second device nor a different account can list, read or mutate the source entry');
  assert.equal(requests.filter(r => r.path.endsWith('/sync')).length, 1, 'Only the explicit rejection probe may upload');
  record('Local upload is retired and the source device retains its pre-upgrade entry');

  const archived = await source.sync.setLifecycle(id, 'archive');
  assert.equal(archived.ok, true, archived.reason); assert.equal(archived.archived, true);
  assert.ok(archived.lifecycleRevision > 0);
  assert.equal((await source.sync.history({ force: true })).chats.length, 0);
  await rejectUpload();
  const archivedAgain = await source.sync.history({ archived: true, force: true });
  assert.equal(archivedAgain.chats[0].id, id);
  assert.equal(archivedAgain.chats[0].lifecycleRevision, archived.lifecycleRevision);
  assert.equal((await source.sync.history()).chats.length, 0);
  record('The source archive survives a rejected upload');

  const restored = await source.sync.setLifecycle(id, 'restore');
  assert.equal(restored.ok, true, restored.reason); assert.equal(restored.archived, false);
  assert.ok(restored.lifecycleRevision > archived.lifecycleRevision);
  assert.equal((await source.sync.history({ force: true })).chats[0].id, id);
  assert.equal((await source.sync.history({ archived: true })).chats.length, 0);
  record('explicit restore returns the conversation to active history');

  const deleted = await source.sync.setLifecycle(id, 'delete');
  assert.equal(deleted.ok, true, deleted.reason); assert.equal(deleted.deleted, true);
  await rejectUpload();
  const afterDelete = await source.sync.history({ force: true });
  assert.equal(afterDelete.chats.length, 0);
  assert.equal((await source.sync.history({ archived: true })).chats.length, 0);
  assert.equal(afterDelete.lifecycle.find(row => row.id === id).deleted, true);
  assert.equal(afterDelete.lifecycle.find(row => row.id === id).lifecycleRevision, deleted.lifecycleRevision);
  record('A late upload cannot resurrect a deleted entry');
  assert.deepEqual((await second.sync.history({ force: true })).lifecycle, []);

  const fresh = client('source', 'fresh-profile');
  const freshHistory = await fresh.sync.history();
  assert.equal(freshHistory.ok, true); assert.equal(freshHistory.chats.length, 0);
  assert.equal(freshHistory.lifecycle.find(row => row.id === id).deleted, true);
  assert.equal((await fresh.sync.history({ archived: true })).chats.length, 0);
  const saved = await fresh.store.directory(fresh.scope);
  assert.equal(saved.items.find(row => row.id === id).deleted, true);
  await fresh.close();
  const restarted = client('source', 'fresh-profile');
  assert.equal((await restarted.store.directory(restarted.scope)).items.find(row => row.id === id).deleted, true);
  assert.equal((await restarted.sync.history()).chats.length, 0);
  record('A fresh profile on the source device and a reopened SQLite store retain the tombstone');

  assert.deepEqual(requests.filter(r => r.path.endsWith('/sync')).map(r => r.status), [410, 410, 410],
    'Only the three explicit rejection probes may reach the old endpoint');
  const directoryRequests = requests.filter(row => row.path === '/api/v1/account-conversations' && row.query.limit !== '200');
  assert.ok(directoryRequests.length >= 5);
  assert.ok(directoryRequests.every(row => row.query.limit === '100' && row.status === 200));
  assert.equal(requests.filter(row => row.status === 422).length, 1, 'Only the explicit negative control may return 422');
  return { passed: checks.length, httpRequests: requests.length, defaultDirectoryRequests: directoryRequests.length,
    database: 'temporary SQLite', boundary: 'real HTTP/router/store; synthetic identities; no UI or production environment' };
}

async function cleanup() {
  await Promise.allSettled([...syncs].map(sync => sync.close()));
  if (child && child.exitCode === null && child.signalCode === null) {
    if (connection) {
      try { await fetch(hub + '/__fixture__/shutdown', { method: 'POST',
        headers: { 'X-Fixture-Key': connection.key }, signal: AbortSignal.timeout(2000) }); } catch (_) {}
    }
    for (let i = 0; i < 40 && child.exitCode === null && child.signalCode === null; i++) await delay(50);
    if (child.exitCode === null && child.signalCode === null) {
      // Only the exact child created by this test, never process names or ports.
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill(); await Promise.race([exited, delay(2000)]);
    }
  }
  const resolved = path.resolve(root), parent = path.resolve(os.tmpdir());
  assert.equal(path.dirname(resolved), parent);
  assert.ok(path.basename(resolved).startsWith('soduwork-history-http-'));
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

(async () => {
  try { const report = await main(); await cleanup(); console.log(JSON.stringify(report)); }
  catch (error) {
    try { await cleanup(); } catch (cleanupError) { console.error('Cleanup failed: ' + cleanupError.message); }
    console.error(error.stack || String(error)); process.exitCode = 1;
  }
})();
