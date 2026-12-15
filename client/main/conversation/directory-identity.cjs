'use strict';
const fs = require('node:fs');

// The OS identity distinguishes a directory from a replacement at the same
// path. Birth time supplements dev/ino on filesystems that recycle inodes.
function statIdentity(stat) {
  if (!stat.isDirectory()) throw Error('工作目录不可用');
  return stat.ino > 0n ? [stat.dev, stat.ino, stat.birthtimeNs].join(':') : '';
}
function directoryIdentity(directory) {
  return statIdentity(fs.statSync(directory, { bigint: true }));
}
// macOS supplies temporary directories under /var and /tmp even when the
// saved directory identity uses /private. Resolve only the system-owned prefix.
function expandMacSystemAlias(absolute) {
  if (process.platform !== 'darwin') return absolute;
  const prefix = /^\/(?:tmp|var)(?=\/|$)/.exec(absolute)?.[0];
  if (prefix && fs.realpathSync.native(prefix) === '/private' + prefix) return '/private' + absolute;
  return absolute;
}
module.exports = { directoryIdentity, statIdentity, expandMacSystemAlias };
