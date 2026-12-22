'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const journal = require('../main/conversation/file-change-journal');
const history = require('../main/conversation/device-history-artifacts.cjs');
const storage = require('../main/conversation/device-artifact-archive.cjs');
const versions = require('../main/conversation/artifact-versions.cjs');
const runtime = require('../main/conversation/artifact-runtime');
const drafts = require('../main/conversation/connector-draft.cjs');

const http = { type: 'http', url: 'https://example.org/mcp', headers: { Authorization: '' }, enabled: false };
const config = (server = http) => JSON.stringify({ mcpServers: { Orders: server } });

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'studio-draft-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile'), cwd = path.join(root, 'chat'), id = 'chat-studio';
  fs.mkdirSync(profile);
  fs.mkdirSync(cwd);
  const handle = { id, cwd, adapterId: 'pi', inFlight: () => false };
  const sessions = { get: ref => ref === id ? handle : null };
  let previous;
  runtime.bindTurnArchives(handle, () => versions.readers(profile, id, previous.archive, () => {}));
  async function deliver(index, content, flags = {}) {
    const before = await journal.snapshot(cwd);
    fs.writeFileSync(path.join(cwd, 'mcp-config.json'), content);
    const changes = journal.compare(before, await journal.snapshot(cwd), { turnId: 'turn-' + index });
    const captured = await history.capture({ row: handle, previous, verifiedTurn: true,
      journal: { ...changes, userMessageIndex: index, mcpStudio: true, ...flags } });
    previous = await storage.preserve(profile, id, captured, previous, () => {});
    return (await runtime.viewSnapshotAsync(handle)).items.filter(item => item.connectorDraft);
  }
  return { handle, deliver, read: (target, hash) => drafts.read(sessions, id, target, hash) };
}

test('only a completed Studio turn offers a verified frozen connector revision', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.deliver(0, config(), { mcpStudio: false }), []);
  assert.deepEqual(await f.deliver(2, config() + ' ', { failedTurn: true }), []);
  const [candidate] = await f.deliver(4, config() + '  ');
  assert.equal(candidate?.connectorDraft?.target, 'example.org');
  assert.equal(candidate.turnId, 'turn-4');
  assert.equal((await f.read(candidate.artifactId, candidate.versionHash)).name, 'Orders');
  assert.equal(await f.read(candidate.artifactId, '0'.repeat(64)), undefined);
  assert.equal(await f.read('../mcp-config.json', candidate.versionHash), undefined);
  f.handle.inFlight = () => true;
  assert.equal(await f.read(candidate.artifactId, candidate.versionHash), undefined);
  f.handle.inFlight = () => false;
  assert.deepEqual(await f.deliver(6, '{'), []);
  assert.equal(await f.read(candidate.artifactId, candidate.versionHash), undefined);
});

test('Studio keeps only an inert authentication hint from the archived HTTP draft', async t => {
  const f = fixture(t);
  const [item] = await f.deliver(0, config({ ...http, description: 'Bearer Keycloak JWT and a gateway key',
    headers: { Authorization: '', 'X-Gateway': '' } }));
  const draft = await f.read(item.artifactId, item.versionHash);
  assert.equal(item.connectorDraft.authHint, 'login');
  assert.equal(draft.authHint, 'login');
  assert.doesNotMatch(draft.text, /description|JWT|Keycloak|authHint/);
  for (const description of ['OAuth 2.0', '企业单点登录', 'OIDC', 'browser with PKCE', 'SSO']) {
    const result = drafts.prepare(Buffer.from(config({ ...http, description })));
    assert.equal(result.summary.authHint, 'login', description);
  }
  for (const description of ['JWT', 'Bearer', 'myssotest']) {
    const result = drafts.prepare(Buffer.from(config({ ...http, description })));
    assert.equal(result.summary.authHint, undefined, description);
  }
  for (const authHint of ['login', 'static']) {
    const result = drafts.prepare(Buffer.from(config({ ...http, authHint })));
    assert.equal(result.summary.authHint, authHint);
    assert.doesNotMatch(result.text, /authHint/);
  }
});

test('Studio drafts reject populated credentials, enabled connections and untrusted commands', () => {
  for (const row of [{ ...http, enabled: true }, { ...http, headers: { Authorization: 'non-empty' } },
    { ...http, url: 'https://example.org/mcp?auth=non-empty' }, { command: 'node', args: ['main.js'], enabled: false }]) {
    assert.equal(drafts.prepare(Buffer.from(config(row))), undefined);
  }
  const template = drafts.prepare(Buffer.from(config({ command: 'soduwork-connector', args: ['airtable'], enabled: false })));
  assert.equal(template.summary.type, 'template');
  assert.equal(template.summary.target, 'Airtable');
  assert.ok(template.summary.reads > 0);
  assert.ok(template.summary.writes > 0);
});

const flush = () => new Promise(resolve => setImmediate(resolve));
function ui(server = http) {
  const vm = require('node:vm');
  const calls = [], elements = new Map(), receipt = drafts.prepare(Buffer.from(config(server)));
  const catalog = { personal: [], company: [] };
  const node = () => ({ classList: { add() {} }, hidden: false, disabled: false, checked: false });
  const account = { key: 'alice', view: 0, valid: true, ref: 'ref' };
  const layer = { isConnected: true, hidden: false,
    querySelector(key) { if (!elements.has(key)) elements.set(key, node()); return elements.get(key); },
    querySelectorAll(key) { return [this.querySelector(key)]; } };
  const choice = layer.querySelector('[data-use-connection]');
  choice.dataset = { useConnection: '0' };
  const api = {
    taskStorageKey: () => account.key,
    myMcpServers: async () => catalog,
    capabilityCatalog: async () => ({ mcpTemplates: [{ key: 'connector-airtable', configurable: true,
      template: { command: 'soduwork-connector', args: ['airtable'] } }] }),
    previewMyMcpImport: async file => {
      calls.push(['preview', JSON.parse(await file.text())]);
      return { summary: { importable: 1, total: 1 }, servers: [{ name: 'Orders', target: http.url, importable: true }] };
    },
    importMyMcp: async () => {
      calls.push(['import']);
      const row = { ...http, name: 'Orders', id: 'same-id' };
      catalog.personal.push(row);
      return { importedRows: [row] };
    },
    saveMyMcpServer: async () => calls.push(['save']),
    startConnectorOAuth: async () => calls.push(['oauth']),
    probeMyMcpServer: async () => calls.push(['probe']),
  };
  const ctx = { api, h: String, say: value => calls.push(['notice', value]), errorText: error => error.message,
    viewRevision: () => account.view, openModal() { account.view++; layer.hidden = false; return layer; },
    closeModal() { account.view++; layer.hidden = true; } };
  const window = {
    soduWorkAPI: { conversationSession: { connectorDraft: async () => account.valid ?
      { ok: true, text: receipt.text, name: receipt.summary.name } : { ok: false } } },
    SoduWorkConnectorEditor: { open: (...args) => calls.push(['editor', ...args]) },
    NativeChat: { sessionInfo: () => ({ ref: account.ref }), creationReceipt: (ref, kind) => () => calls.push(['done', ref, kind]) },
  };
  for (const source of ['plugin-mcp-gate.js', 'panels-capability-mcp.js'])
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../components/panels', source), 'utf8'), { window, File, URL });
  const button = { isConnected: true, dataset: { connectorDraftRevision: 'a'.repeat(64) }, closest: () => null };
  return { account, calls, catalog, ctx, layer, api,
    open: async () => { await window.SoduWorkMcpManagement.openConversationDraft('ref', 'target', button, ctx); await flush(); },
    confirm: () => {
      const consent = layer.querySelector('[data-mcp-import-consent]');
      consent.checked = true; consent.onchange();
      return layer.querySelector('[data-mcp-import-do]').onclick();
    },
    choose: () => choice.onclick(),
    named: kind => calls.filter(([name]) => kind === name) };
}

test('chat imports a disabled row only on confirmation and resumes the same ID after cancellation', async () => {
  const f = ui();
  await f.open();
  assert.equal(f.named('preview')[0][1].mcpServers.Orders.headers.Authorization, '');
  assert.equal(f.named('import').length, 0);
  f.ctx.closeModal();
  await f.confirm();
  assert.equal(f.named('import').length, 0);
  await f.open();
  await f.confirm();
  assert.equal(f.named('import').length, 1);
  assert.equal(f.named('editor')[0][2].id, 'same-id');
  f.ctx.closeModal();
  await f.open();
  assert.equal(f.named('editor')[1][2].id, 'same-id');
  assert.equal(f.named('import').length, 1);
  assert.equal(f.named('done').length, 0);
  const [, editor, , , options] = f.named('editor')[1];
  options.onSaved({}, 'disabled', false);
  assert.equal(f.named('done').length, 0);
  options.onSaved({}, 'enabled', true);
  assert.deepEqual(f.named('done'), [['done', 'ref', 'connector']]);
  await assert.rejects(editor.api.saveMyMcpServer({ ...http, url: 'https://unrelated.invalid' }), /草稿/);
  f.account.valid = false;
  for (const method of ['saveMyMcpServer', 'startConnectorOAuth', 'probeMyMcpServer'])
    await assert.rejects(editor.api[method](), /草稿/);
  assert.equal(f.calls.some(([kind]) => ['save', 'oauth', 'probe'].includes(kind)), false);
});

test('chat never overwrites an unrelated name, auto-selects an account or imports on stale consent', async () => {
  for (const mutate of [f => { f.account.valid = false; }, f => { f.account.key = 'bob'; },
    f => { f.account.ref = 'other'; }, f => f.catalog.personal.push({ name: 'Orders' })]) {
    const f = ui();
    await f.open();
    mutate(f);
    await f.confirm();
    assert.equal(f.named('import').length + f.named('editor').length, 0);
  }
  const f = ui();
  f.catalog.personal.push({ ...http, name: 'Orders', url: 'https://different.invalid/mcp', id: 'old', enabled: true });
  await f.open();
  assert.equal(f.named('preview').length + f.named('editor').length + f.named('done').length, 0);
  f.catalog.personal[0].url = http.url;
  await f.open();
  assert.equal(f.named('done').length, 0);
  await f.choose();
  assert.equal(f.named('done').length, 1);
  assert.equal(f.named('save').length + f.named('import').length + f.named('editor').length, 0);
});

test('a verified built-in connector opens the matching editor without uploading a configuration', async () => {
  const f = ui({ command: 'soduwork-connector', args: ['airtable'], enabled: false, enabledTools: ['list_bases'] });
  await f.open();
  assert.equal(f.named('preview').length + f.named('import').length, 0);
  assert.equal(f.named('editor')[0][3].key, 'connector-airtable');
  assert.equal(f.named('editor')[0][4].draft.enabledTools[0], 'list_bases');
});

test('company connections require a matching active selection and never enter the personal editor', async () => {
  const f = ui();
  f.catalog.company.push({ ...http, name: 'Orders', id: 'company-id', enabled: true });
  await f.open();
  assert.equal(f.named('editor').length + f.named('preview').length + f.named('done').length, 0);
  f.catalog.enabledCompany = ['Orders'];
  await f.open();
  f.catalog.enabledCompany = [];
  await f.choose();
  assert.equal(f.named('done').length, 0);
  f.catalog.enabledCompany = ['Orders'];
  await f.open();
  await f.choose();
  assert.equal(f.named('done').length, 1);
  assert.equal(f.named('editor').length + f.named('preview').length + f.named('save').length, 0);
});

test('the artifact index contains only public metadata and authorization fails if the archived bytes change', async t => {
  const f = fixture(t);
  const [candidate] = await f.deliver(0, config());
  const [shown] = runtime.decorate('ref', { items: [candidate] }, f.handle);
  assert.equal(shown.connectorDraft.authentication, 'headers');
  assert.doesNotMatch(JSON.stringify(shown), /Authorization|mcpServers|https:\/\/example\.org/);
  fs.writeFileSync(candidate.path, config({ ...http, url: 'https://different.invalid' }));
  assert.equal(await f.read(candidate.artifactId, candidate.versionHash), undefined);
});
