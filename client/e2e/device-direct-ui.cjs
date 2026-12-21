'use strict';
const { app, BrowserWindow } = require('electron');
const path = require('node:path'), fs = require('node:fs/promises'), assert = require('node:assert/strict');
require('./lib/isolated-profile.cjs').isolateProfile(app, 'device-direct-ui');
const output = process.argv[2];
if (!output || !path.isAbsolute(output)) throw Error('Absolute evidence directory required');
let win;
const js = source => win.webContents.executeJavaScript(source, true);
async function until(source) {
  for (let i = 0; i < 100; i++) {
    if (await js('Boolean(' + source + ')')) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const detail = await js('document.querySelector("[data-status]")?.textContent || "No status surface"');
  throw Error('Timed out: ' + source + ' (' + detail + ')');
}
const click = selector => js('document.querySelector(' + JSON.stringify(selector) + ').click();void 0');
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  win = new BrowserWindow({ show: false, width: 900, height: 900,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }, offscreen: true });
  win.webContents.on('console-message', (_event, ...args) => {
    const message = typeof args[1] === 'string' ? args[1] : _event.message || '';
    if (message && !message.includes('Electron Security Warning')) console.log(message);
  });
  await win.loadFile(path.join(__dirname, 'fixtures/device-direct.html'));
  await click('#open'); await until('document.querySelectorAll("[data-target] option").length===2');
  assert.equal(await js('document.querySelector("[data-target] option[value=phone-c]")'), null);
  assert.equal(await js('document.querySelector("[data-preview]").disabled'), true);
  assert.equal(await js('document.querySelector("[data-direct-panel=transfer]").hidden'), false);
  await click('[data-direct-view=receive]');
  assert.equal(await js('document.querySelector("[data-offer]").disabled'), true);
  await click('[data-listen]');
  await until('!document.querySelector("[data-offer]").disabled');
  assert.equal(await js('document.querySelector("[data-listen-form]").hidden'), true);
  await click('[data-offer]'); await until('!document.querySelector("[data-offer-box]").hidden');
  assert.equal(await js('JSON.parse(document.querySelector("[data-offer-value]").value).deviceId'), 'desktop-a');
  await click('[data-read-offer]'); await until('calls.some(row=>row[0]==="offer" && row[1]?.access==="history-read")');
  await click('[data-stop]');
  await until('document.querySelector("[data-offer]").disabled && !document.querySelector("[data-listen-form]").hidden');
  assert.equal(await js('document.querySelector("[data-offer-value]").value'), '');
  await click('[data-direct-view=connect]');
  await js(`document.querySelector('[data-endpoint]').value = 'tls://127.0.0.1:4343';
    document.querySelector('[data-pair-input]').value = JSON.stringify({ deviceId:'desktop-b', offer:'fixture' });
    document.querySelector('[data-connect-form]').requestSubmit();`);
  await until('!document.querySelector("[data-direct-panel=peers]").hidden');
  assert.equal(await js('calls.find(row => row[0] === "connect")[1].expectedDeviceId'), 'desktop-b');
  assert.equal(await js('document.querySelector("[data-pair-input]").value'), '');
  await click('[data-browse-history]'); await until('document.querySelector("[data-history-body] button")');
  await click('[data-history-body] button'); await until('document.querySelector("[data-history-body] article p")?.textContent==="<remote output>"');
  assert.equal(await js('document.querySelector("[data-target] option[value=reader-c]")'), null);
  await click('[data-direct-view=transfer]');
  await js('document.querySelector("[data-target]").value="desktop-b";document.querySelector("[data-target]").dispatchEvent(new Event("change"));void 0');
  await click('[data-preview]'); await until('document.querySelectorAll(".device-direct-files input").length===2');
  assert.equal(await js('document.querySelectorAll(".device-direct-files input:checked").length'), 0);
  assert.equal(await js('document.querySelector("[data-workspace-notice]").textContent'), 'Synthetic <workspace> notice; history can still transfer.');
  assert.equal(await js('document.querySelector("[data-workspace-notice]").children.length'), 0);
  assert.equal(await js('calls.filter(row=>row[0]==="start").length'), 0);
  await js('document.querySelector(".device-direct-files input").checked=true;void 0');
  await click('[data-start]'); await until('calls.some(row=>row[0]==="start")');
  const start = await js('calls.find(row=>row[0]==="start")[1]');
  assert.deepEqual(start.selectedPaths, ['chosen.txt']); assert.equal(start.operationId, 'op-synthetic');
  assert.equal(start.ref, 'ref-a'); assert.equal(start.targetDeviceId, 'desktop-b');
  await click('[data-close]'); await click('#open'); await until('document.querySelectorAll(".device-direct-receipt").length===1');
  assert.equal(await js('document.querySelector("[data-offer-value]").value'), '');
  // Switching accounts closes the surface and cannot expose old pairing data.
  await js('owner="owner-b";dispatchEvent(new Event("soduwork-data-scope-changed"));void 0');
  assert.equal(await js('document.querySelector(".device-direct-dialog")'), null);
  await click('#open'); await until('document.querySelector(".device-direct-dialog:not([aria-busy])")');
  assert.equal(await js('document.querySelectorAll(".device-direct-receipt").length'), 0);
  win.setContentSize(430, 520);
  await until('innerWidth === 430 && innerHeight === 520');
  await js("document.documentElement.style.setProperty('--font-scale','1.15')");
  for (const view of ['receive','connect','peers','transfer']) {
    await click('[data-direct-view=' + view + ']');
    assert.ok(await js(`(() => {
      const body = document.querySelector('.device-direct-body'), dialog = body.closest('dialog');
      const rect = dialog.getBoundingClientRect();
      return rect.top >= 38 && rect.bottom <= innerHeight - 38 && body.clientHeight > 100 &&
        [dialog,body].every(el => el.scrollWidth <= el.clientWidth + 1);
    })()`), 'Narrow layout ' + view);
  }
  await fs.mkdir(output, { recursive: true });
  await fs.writeFile(path.join(output, 'report.json'), JSON.stringify({ ok: true,
    verification: 'Real Electron renderer with synthetic direct-service callbacks; no live devices or model calls',
    checks: ['desktop-only migration targets', 'files opt in', 'workspace notice as text', 'selected file submission', 'durable operation reference', 'scope fencing', 'narrow layout'] }, null, 2));
  console.log('device-direct-ui: migration and read-only history checks passed');
  win.destroy(); app.quit();
}).catch(error => { console.error(error); win?.destroy(); app.exit(1); });
