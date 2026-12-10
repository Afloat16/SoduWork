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
module.exports = { directoryIdentity, statIdentity };
