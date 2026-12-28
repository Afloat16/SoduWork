'use strict';
// Run with node e2e/windows-workspace-frame.cjs [--force-device-scale-factor=2].
// capturePage omits the Windows non-client area where the black seam appears.
const os = require('node:os');
const build = Number(os.release().split('.')[2]);
if (process.platform !== 'win32' || build < 14393 || build >= 22000) {
  console.log('Skipping Windows 10 workspace frame probe');
  process.exit(0);
}
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = require('node:child_process').spawnSync(electron, [__filename, ...process.argv.slice(2)],
    { env, stdio: 'inherit', windowsHide: true, timeout: 30000 });
  process.exit(result.status ?? 1);
}
const { app, BrowserWindow, Menu, ipcMain } = electron;
const path = require('node:path'), fs = require('node:fs'), assert = require('node:assert/strict');
const delay = require('node:timers/promises').setTimeout;
const execFile = require('node:util').promisify(require('node:child_process').execFile);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-frame-'));
app.setPath('userData', profile);
if (!app.commandLine.hasSwitch('force-device-scale-factor')) app.commandLine.appendSwitch('force-device-scale-factor', '2');
app.whenReady().then(async () => {
  const titlebar = require('../main/workspace-titlebar.cjs').create({ app, BrowserWindow, Menu, ipcMain });
  const options = titlebar.windowOptions(path.resolve(__dirname, '..'), 'workspace');
  assert.ok(options.titleBarOverlay);
  assert.equal(options.hasShadow, true);
  const win = new BrowserWindow({ show: false, width: 420, height: 260, skipTaskbar: true,
    backgroundColor: '#faf9fc', ...options });
  titlebar.attach(win, options);
  const handle = win.getNativeWindowHandle().readUInt32LE().toString();
  async function probe(stage) {
    await delay(1500);
    assert.ok(!win.isMaximized() && win.isResizable() && win.hasShadow(), stage);
    const { stdout } = await execFile('powershell.exe', ['-NoProfile', '-NonInteractive',
      '-File', path.join(__dirname, 'windows-workspace-frame.ps1'), handle], { windowsHide: true, timeout: 8000 });
    console.log(stage, stdout.trim());
  }
  await win.loadURL('data:text/html,<body style="background:rgb(250,249,252)">');
  win.showInactive();
  await probe('initial');
  win.maximize();
  await delay(450);
  assert.ok(win.isMaximized());
  win.unmaximize();
  await probe('restored');
  win.destroy();
}).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
