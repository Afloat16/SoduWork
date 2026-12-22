'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// Older desktops could exit with an unfinished credential file. Only remove
// that exact file in an inactive transaction owned by the current profile.
function cleanupLegacy(app, temp = os.tmpdir()) {
  const profile = crypto.createHash('sha256').update(app.getPath('userData')).digest('hex').slice(0, 24);
  function privateDirectory(dir) {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(dir) === dir &&
      (process.platform === 'win32' || (stat.uid === process.getuid() && !(stat.mode & 0o077)));
  }
  try {
    const root = path.join(fs.realpathSync(temp), 'soduwork-connector-secrets-' + profile);
    if (!fs.existsSync(root) || !privateDirectory(root)) return;
    for (const name of fs.readdirSync(root)) {
      const other = /^entry-(\d+)-[\da-f]{32}$/.exec(name);
      if (!other) continue;
      if (Number(other[1]) !== process.pid) {
        try { process.kill(Number(other[1]), 0); continue; } catch (error) { if (error.code !== 'ESRCH') continue; }
      }
      try {
        const dir = path.join(root, name);
        if (!privateDirectory(dir)) continue;
        const file = path.join(dir, 'soduwork-connector-secret.txt');
        if (fs.lstatSync(file).isFile()) fs.unlinkSync(file);
        fs.rmdirSync(dir);
      } catch { /* Leave other files and inaccessible entries untouched. */ }
    }
  } catch { /* An inaccessible temporary directory must not block startup. */ }
}
module.exports = { cleanupLegacy };
