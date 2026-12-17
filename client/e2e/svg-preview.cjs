'use strict';
// Exercise production preload, IPC, workbench and image decoder in a separate
// Electron profile. No desktop account, external service or model is used.
const { app, BrowserWindow, ipcMain, net, nativeImage } = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict');
const { renderSvg } = require('../main/svg-preview.cjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-svg-'));
app.setPath('userData', path.join(dir, 'profile'));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win, server;
const js = source => win.webContents.executeJavaScript(source);
async function waitFor(expression) {
  for (let n = 0; n < 150; ++n) {
    if (await js(expression)) return;
    await delay(60);
  }
  throw Error('Timed out: ' + expression + ' / ' + await js('document.body.innerText.slice(-300)'));
}

async function run() {
  const work = path.join(dir, 'files');
  fs.mkdirSync(work);
  const name = 'illustration.SVG', width = 1200, height = 900;
  const original = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 900" width="1200" height="900">' +
    '<defs><linearGradient id="shade"><stop stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient></defs>' +
    '<rect width="1200" height="900" fill="url(#shade)"/><text y="50">测试</text></svg>');
  const target = path.join(work, name);
  fs.writeFileSync(target, original);
  const outputs = require('../main/pi-session/outputs');
  const handle = { cwd: work, outputSnapshot: () => outputs.scan(work, 0, 0) };
  const session = { get: ref => ref === 'preview-fixture' ? handle : null };
  require('../main/pi-session/artifact-ipc').install({ app, ipcMain, BrowserWindow, session, workDir: () => work });
  let probes = 0, fetched = 0;
  const route = '/api/v1/attachments/vector001?ticket=fixture-ticket-0123456789';
  server = require('node:http').createServer((req, res) => {
    if (!req.url.startsWith(route)) { probes++; res.writeHead(404); res.end(); return; }
    fetched++;
    res.writeHead(200, { 'Content-Type': fetched === 1 ? 'image/svg+xml; charset=utf-8' : 'application/octet-stream',
      'Content-Disposition': 'attachment', 'X-Content-Type-Options': 'nosniff' });
    res.end(original);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const hub = 'http://127.0.0.1:' + server.address().port;
  const saved = path.join(dir, 'saved.svg');
  require('../main/attachment-files').install({ app, net, ipcMain, BrowserWindow, identityOf: () => ({ hub }),
    ownerOf: () => 'isolated', dialog: { showSaveDialog: async () => ({ filePath: saved }) } });
  win = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: {
    preload: path.join(__dirname, '../preload.js'), contextIsolation: true, nodeIntegration: false,
    sandbox: true, offscreen: true, backgroundThrottling: false,
  } });
  handle.attachedWindow = win;
  const page = path.join(__dirname, 'fixtures/output-preview.html');
  const loaded = 'document.querySelector(".ncw-image img")?.naturalWidth===' + width +
    ' && document.querySelector(".ncw-image img")?.naturalHeight===' + height;
  await win.loadFile(page);
  await js('window.previewMarkdown=' + JSON.stringify('![Vector](' + name + ')') +
    ';ChatOutputLinks.load(soduWorkAPI.conversationSession,"preview-fixture",[],[],null).then(configure)');
  await waitFor('document.querySelector("#list .noutput-image")');
  await js('document.querySelector("#list .noutput-image").click()');
  await waitFor(loaded);
  async function verifyReference() {
    await js('window.quoted=null;window.petSay=message=>window.quoted={error:message};' +
      'document.addEventListener("soduwork-workbench-reference", async e=>{' +
      'const file=e.detail.attachment; window.quoted=file?{name:file.name,text:await file.text()}:{error:"missing original"}' +
      '},{once:true});document.querySelector("[data-wb-reference]").click()');
    await waitFor('window.quoted');
    const quoted = await js('window.quoted');
    assert.equal(quoted.error, undefined);
    assert.equal(quoted.name, name);
    assert.equal(quoted.text, original.toString());
  }
  await verifyReference();
  const local = await js('document.querySelector(".ncw-image img").src');
  assert.match(local, /^data:image\/png;base64,/);
  const image = nativeImage.createFromDataURL(local);
  assert.deepEqual(image.getSize(), { width, height });
  assert.notDeepEqual(image.crop({ x: 80, y: 400, width: 1, height: 1 }).toBitmap(),
    image.crop({ x: 1100, y: 400, width: 1, height: 1 }).toBitmap());
  assert.deepEqual(fs.readFileSync(target), original);
  const staged = await require('../main/pi-session/attachments').readImage(target);
  assert.equal(staged.mimeType, 'image/png');
  assert.deepEqual(nativeImage.createFromBuffer(staged.data).getSize(), { width, height });
  // The OS handoff opens an isolated input before its first output scan.
  const contract = require('../main/pi-session/attachment-contract');
  const incoming = { name, path: target, kind: 'file', type: 'image/svg+xml', nativeReference: true,
    previewRef: contract.previewRef(target), size: original.length };
  await win.loadURL('about:blank');
  await win.loadFile(page);
  await js('configure([]);ChatWorkbench.openInput(' + JSON.stringify(incoming) + ')');
  await waitFor(loaded);
  assert.equal(await js('document.querySelector(".ncw-image img").src') === local, true);
  await verifyReference();
  const outside = path.join(dir, 'outside.svg');
  fs.writeFileSync(outside, original);
  assert.equal((await js('soduWorkAPI.conversationSession.attachmentImage("preview-fixture",' +
    JSON.stringify(contract.previewRef(outside)) + ',"full")')).ok, false);
  const tall = path.join(work, 'tall.svg');
  fs.writeFileSync(tall, '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="5000"><path d="M0 0L1 1"/></svg>');
  const token = contract.previewRef(tall);
  const input = await js('soduWorkAPI.conversationSession.attachmentImage("preview-fixture",' +
    JSON.stringify(token) + ',"thumbnail")');
  assert.equal(input.ok, true, input.reason);
  assert.deepEqual(nativeImage.createFromBuffer(Buffer.from(input.data, 'base64')).getSize(), { width: 1, height: 192 });
  const thumbnail = await require('../main/library-thumbnail.cjs').create({
    guard() {}, checkedFile: path => fs.promises.lstat(path),
  }, target, nativeImage, () => fs.promises.readFile(target));
  assert.deepEqual(nativeImage.createFromBuffer(Buffer.from(thumbnail.data, 'base64')).getSize(), { width: 256, height: 192 });
  const row = { id: 'vector001', filename: name, role: 'output', url: route };
  const task = { artifactId: 'cloud-vector', taskId: 'task', attachmentId: row.id, name, kind: 'task-file', at: 1 };
  for (let i = 0; i < 2; ++i) {
    await win.loadURL('about:blank');
    await win.loadFile(page);
    await js('window.SoduWorkAPI={listAttachments:async()=>[' + JSON.stringify(row) +
      '],attachmentUrl:row=>' + JSON.stringify(hub) + '+row.url};window.previewMarkdown="SVG";configure([' +
      JSON.stringify(task) + ']);ChatWorkbench.openOutput("cloud-vector");void 0');
    await waitFor(loaded);
    assert.equal(await js('document.querySelector(".ncw-image img").src') === local, true);
    await verifyReference();
    assert.deepEqual(await js('errors'), []);
  }
  assert.ok(fetched >= 2);
  assert.equal((await js('soduWorkAPI.downloadAttachment(' + JSON.stringify({ url: hub + route, filename: name }) + ')')).ok, true);
  assert.deepEqual(fs.readFileSync(saved), original);
  const example = content => Buffer.from('<svg width="120" height="60" xmlns="http://www.w3.org/2000/svg">' + content + '</svg>');
  for (const bad of [example('<script>1</script>'), example('<g>'), Buffer.from('<html/>'),
    Buffer.from('<!DOCTYPE svg [<!ENTITY x "invalid">]><svg/>'), Buffer.alloc(20 * 1024 * 1024 + 1)]) {
    await assert.rejects(renderSvg(bad));
  }
  const guarded = await renderSvg(example('<rect width="50" height="50"/><image href="' + hub + '/blocked"/>'));
  assert.equal(guarded.mimeType, 'image/png');
  const fragment = await renderSvg(Buffer.from('<svg viewBox="0 0 200 100"><circle r="10"/></svg>'), 128);
  assert.deepEqual(nativeImage.createFromBuffer(Buffer.from(fragment.data, 'base64')).getSize(), { width: 128, height: 64 });
  await delay(100);
  assert.equal(probes, 0);
  console.log('SVG local, OS input, staged, signed task, reopen, download, malformed input, limits and network isolation passed');
}

app.whenReady().then(run).then(() => finish(0), error => { console.error(error); finish(1); });
function finish(code) {
  server?.close();
  win?.destroy();
  app.exit(code);
}
