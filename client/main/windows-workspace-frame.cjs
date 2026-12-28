'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// DWM coordinates are physical pixels. Electron's rounded DIP bounds cannot
// distinguish a normal 1px rim from an extra exposed pixel at fractional DPI.
async function syncFrame(win) {
  const handle = win.getNativeWindowHandle().readUInt32LE(0);
  const script = await fs.promises.readFile(path.join(__dirname, 'windows-workspace-frame.ps1'), 'utf8');
  if (win.isDestroyed()) return;
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  return new Promise(resolve => {
    // Pass the bundled script from ASAR and only the main process's own HWND.
    execFile(exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 5000, env: { ...process.env,
        SODUWORK_FRAME_HWND: String(handle), SODUWORK_FRAME_PID: String(process.pid) } },
      (error, output) => resolve(error ? 'unavailable' : output.trim()));
  });
}

function watch(win, sync = syncFrame) {
  let timer, aligned = false, generation = 0;
  function schedule() {
    clearTimeout(timer);
    if (aligned) return;
    const current = ++generation;
    timer = setTimeout(async () => {
      if (win.isDestroyed() || !win.isVisible() || win.isMaximized() || win.isMinimized() || win.isFullScreen()) return;
      const result = await sync(win).catch(() => 'unavailable');
      // An aligned frame needs no helper on subsequent restores. Windows
      // resets a custom DWM extension on maximize, so reapply only if needed.
      if (generation === current) aligned = result === 'aligned' || result === 'unavailable';
    }, 80);
  }
  win.hookWindowMessage(0x02e0 /* WM_DPICHANGED */, () => { aligned = false; schedule(); });
  for (const event of ['show', 'unmaximize', 'restore', 'leave-full-screen']) win.on(event, schedule);
  win.once('closed', () => clearTimeout(timer));
}

module.exports = { watch };
