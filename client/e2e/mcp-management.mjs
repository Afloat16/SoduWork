// Exercise the actual client components, Hub authentication and local installer.
// Every profile, database and package is isolated; no live accounts or models are used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { CdpPage, delay } from './lib/cdp.mjs';
const require = createRequire(import.meta.url);
// Preserve the Node entry point, but load the production preload in a trusted Electron frame.
if (!process.versions.electron) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawnSync(require('electron'), [fileURLToPath(import.meta.url)], { stdio: 'inherit', env, timeout: 120000 });
  process.exit(child.status ?? 1);
}
const { app } = require('electron');
const { desktop } = require('./lib/mcp-desktop.cjs');
const local = require('../main/personal-connectors/index.cjs');
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-mcp-e2e-'));
const output = path.resolve(process.env.MCP_E2E_OUTPUT || path.join(root, 'evidence'));
fs.mkdirSync(output, { recursive: true });
const checks = [];
app.setPath('userData', path.join(root, 'desktop'));
app.setPath('sessionData', path.join(root, 'session'));
app.disableHardwareAcceleration();
let fixture;

const check = (label, value = true) => { assert.ok(value, label); checks.push(label); console.log('PASS ' + label); };
async function port() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise(r => s.close(r));
  return p;
}
async function until(fn, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { try { const value = await fn(); if (value) return value; } catch {} await delay(150); }
  throw new Error('Timed out waiting for fixture');
}
let base, backend, logs, tokens;
async function start() {
  const hubPort = await port();
  base = 'http://127.0.0.1:' + hubPort;
  logs = fs.openSync(path.join(output, 'backend.log'), 'w');
  const python = process.env.PYTHON_BIN || process.env.SODUWORK_TEST_PYTHON || path.join(repo, process.platform === 'win32' ? 'hub-backend/.venv/Scripts/python.exe' : 'hub-backend/.venv/bin/python');
  backend = spawn(python,
    ['-u', 'e2e_mcp_management_server.py', String(hubPort), root],
    { cwd: path.join(repo, 'hub-backend'), windowsHide: true, stdio: ['ignore', logs, logs] });
}
async function catalog(who, conversation = false) {
  const endpoint = '/api/v1/mcp-servers' + (conversation ? '?conversation=true' : '');
  const response = await fetch(base + endpoint, { headers: { Authorization: 'Device ' + tokens[who] } });
  assert.equal(response.status, 200);
  return response.json();
}
async function browser() {
  fixture = await desktop(base, tokens);
  const contents = fixture.win.webContents;
  const page = new CdpPage();
  contents.debugger.attach();
  page.call = (method, params = {}) => contents.debugger.sendCommand(method, params);
  contents.debugger.on('message', (_, method, params) => page.onMessage({ data: JSON.stringify({ method, params }) }));
  await page.call('Runtime.enable');
  await page.call('Log.enable');
  await page.evaluate('openCapabilityPanel(); true');
  await click(page, '[data-cap-tab="connections"]');
  await page.waitFor(() => !!document.querySelector('[data-mcp-import]'));
  return page;
}
async function click(page, selector) {
  await page.waitFor(s => !!document.querySelector(s), selector, 15000);
  await delay(250);
  const box = await page.run(s => {
    const el = document.querySelector(s);
    el.scrollIntoView({block:'center'});
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, selector);
  await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...box });
  await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...box });
}
async function shot(page, name) {
  const image = await page.call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.writeFileSync(path.join(output, name + '.png'), Buffer.from(image.data, 'base64'));
}
app.whenReady().then(async () => {
  await start();
  tokens = await until(async () => (await fetch(base + '/fixture/auth')).json());
  const alice=await browser();
  if (await alice.run(() => Boolean(document.querySelector('.connector-toolbar-menu'))))
    await click(alice,'.connector-toolbar-menu summary');
  await click(alice,'[data-mcp-import]');
  const packageText=await(await fetch(base+'/fixture/package')).text();
  const importedUrl=JSON.parse(packageText).mcpServers.business.url;
  await alice.waitFor(()=>!!document.querySelector('[data-mcp-file]'));
  await alice.run(text => {
    const input = document.querySelector('[data-mcp-file]');
    const data = new DataTransfer();
    data.items.add(new File([text], 'mcp-config.json', { type: 'application/json' }));
    input.files = data.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, packageText);
  await alice.waitFor(()=>!!document.querySelector('.cap-mcp-import-row'));
  check('configuration preview shows one valid connection',await alice.run(()=>document.querySelector('[data-mcp-preview]').textContent.includes('1 / 1')));
  check('preview never echoes credentials',!await alice.run(()=>document.body.innerText.includes('private-fixture-key')));
  await shot(alice,'01-import-preview');
  await click(alice,'[data-mcp-import-consent]');await click(alice,'[data-mcp-import-do]');
  // A successful import opens the same connection editor with the imported
  // non-secret values already populated; credentials remain write-only.
  await alice.waitFor(()=>!!document.querySelector('#capMcpUrl'));
  check('import opens a prefilled MCP editor',await alice.run(expected=>document.querySelector('#capMcpUrl').value===expected, importedUrl));
  const { service, actor, identity } = fixture;
  const imported = service.list(actor).find(row => row.name === 'business');
  check('imported connection starts disabled', imported?.enabled === false);
  check('editor offers to enable the imported connection', await alice.run(() =>
    document.querySelector('#capMcpSave').textContent.includes('启用并连接')));
  await click(alice,'.cap-mcp-advanced summary');
  await click(alice,'#capMcpCheck');
  await alice.waitFor(()=>document.querySelector('#capMcpProbe').classList.contains('idle'),null,30000);
  check('personal connector probe reaches the Runner handler',await alice.run(()=>document.querySelector('#capMcpProbe').textContent.includes('连接配置已就绪')));
  await shot(alice,'02-personal-test');
  await click(alice,'#capMcpSave');
  await alice.waitFor(()=>document.querySelector('#capModalLayer').hidden);
  // Save the same local connection from the editor immediately after each directory edit.
  const row = '[data-connection-key="personal:' + imported.id + '"]';
  for (const [field, value] of [['tags', 'work'], ['name', 'business-local']]) {
    await click(alice, row + ' summary');
    await click(alice, row + ' [data-edit-connection-' + field + ']');
    await alice.run(({field, value}) => {
      const input = document.querySelector('[data-connection-' + field + ']');
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, {field, value});
    await click(alice, '[data-' + field + '-save]');
    await alice.waitFor(() => document.querySelector('#capModalLayer').hidden);
    await click(alice, row + ' .connector-manage');
    await click(alice, '#capMcpSave');
    await alice.waitFor(() => document.querySelector('#capModalLayer').hidden, null, 30000);
    const current = service.list(actor).find(item => item.id === imported.id);
    check('editor save preserves local ' + field, field === 'tags' ? current.tags.includes(value) : current.name === value);
  }
  const saved = service.list(actor, true).find(row => row.id === imported.id);
  check('saving enables the same connector for conversation use', saved?.enabled === true);
  check('the conversation catalog omits private settings', !JSON.stringify(saved).includes(importedUrl) &&
    !JSON.stringify(saved).includes('private-fixture-key'));
  check('neither Hub catalog receives the personal connection',
    !(await catalog('alice')).personal.length && !(await catalog('alice', true)).personal.length);
  check('the renderer makes no Hub mutations for local setup', !fixture.requests.some(request =>
    request.path.includes('/mcp-servers') && !['GET', 'OPTIONS'].includes(request.method)));
  const denied = await fetch(base + '/fixture/call', { method: 'POST', headers: {
    'Content-Type': 'application/json', Authorization: 'Device ' + actor.session },
    body: JSON.stringify({ server: saved.name, tool: 'read_status' }) });
  check('the Hub cannot invoke the desktop-only tool', denied.status === 400);
  const directory = local.merge(actor, { personal: [] });
  const lease = local.forTurn(actor, directory, { id: saved.id, server: saved.name,
    kind: 'personal', mode: 'read', revision: saved.readRevision });
  const invoke = (owner, tool) => lease.dispatch(owner, { id: 1, jsonrpc: '2.0', method: 'tools/call',
    params: { name: 'plugin_mcp_call', arguments: { server: saved.name, tool, arguments: {} } } },
  AbortSignal.timeout(30000));
  const reply = await invoke(actor, 'read_status');
  check('private Runner returns a real business result', JSON.stringify(reply).includes('BUSINESS_OK:read_status'));
  await assert.rejects(invoke(actor, 'delete_item'));
  await assert.rejects(invoke(identity('bob'), 'read_status'));
  check('the read lease denies writes and account switching', service.list(identity('bob')).length === 0);
  const other = await catalog('bob');
  check('another client cannot discover the personal connection',
    ![...other.personal, ...other.company].some(row => row.id === saved.id || row.name === saved.name));
  await alice.waitFor(() => !!document.querySelector('[data-edit-connection-name]'));
  check('personal connector menu has no company sharing workflow', await alice.run(() => {
    const menu = document.querySelector('[data-edit-connection-name]').closest('.connector-row-menu');
    return menu && !/共享到公司|共享记录/.test(menu.textContent);
  }));
  await alice.run(id => SoduWorkAPI.deleteMyMcpServer(id).then(() => true), saved.id);
  await assert.rejects(invoke(actor, 'read_status'));
  check('uninstall revokes the existing lease', service.list(actor).length === 0);
  check('no JavaScript errors or failed HTTP requests', !alice.takeRuntimeErrors().length &&
    !(await alice.evaluate('errors.length')) && !fixture.failed.length);
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ checks }, null, 2));
  console.log(JSON.stringify({ passed: checks.length }));
}).catch(async error => {
  console.error(error.message);
  if (fixture) console.error('Failed fixture requests', fixture.failed.length);
  process.exitCode = 1;
}).finally(() => {
  fixture?.win.destroy();
  backend?.kill();
  if (logs !== undefined) fs.closeSync(logs);
  app.exit(process.exitCode || 0);
});
