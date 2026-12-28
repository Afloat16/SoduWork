'use strict';

// The bridge receives a fresh opaque handle per turn. A directory listing
// reveals only digests and sealed local leases, never the handles or tickets.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const pattern = /^sw-turn-([0-9a-f]{64})\.json$/;
function create(root) {
  return path.join(root, 'sw-turn-' + crypto.randomBytes(32).toString('hex') + '.json');
}
function key(handle) {
  const match = pattern.exec(path.basename(handle));
  if (!match) throw Error('Invalid turn handle');
  return Buffer.from(match[1], 'hex');
}
function location(handle) {
  return path.join(path.dirname(handle), crypto.createHash('sha256').update(key(handle)).digest('hex') + '.sealed');
}
function save(handle, config, replace = false) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(handle), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(config), 'utf8'), cipher.final()]);
  const record = Buffer.concat([iv, cipher.getAuthTag(), data]);
  const file = location(handle);
  // Never follow a replacement link, even when extending a live plugin grant.
  if (replace) fs.unlinkSync(file);
  fs.writeFileSync(file, record, { flag: 'wx', mode: 0o600 });
}
function load(handle) {
  if (!pattern.test(path.basename(handle))) return JSON.parse(fs.readFileSync(handle, 'utf8'));
  const record = fs.readFileSync(location(handle));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(handle), record.subarray(0, 12));
  decipher.setAuthTag(record.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(record.subarray(28)), decipher.final()]).toString('utf8'));
}
module.exports = { create, location, save, load };
