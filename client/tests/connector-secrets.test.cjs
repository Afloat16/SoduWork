'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { cleanupLegacy } = require('../main/connector-secrets.cjs');
const secretFile = require('../core/connector-secret-file');
const attachments = require('../main/pi-session/attachments');

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-legacy-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const profile = path.join(temp, 'profile');
  const digest = crypto.createHash('sha256').update(profile).digest('hex').slice(0, 24);
  const root = path.join(temp, 'soduwork-connector-secrets-' + digest);
  const add = pid => {
    const dir = path.join(root, 'entry-' + pid + '-' + crypto.randomBytes(16).toString('hex'));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'soduwork-connector-secret.txt');
    fs.writeFileSync(file, secretFile.marker + ' synthetic');
    return file;
  };
  return { temp, profile, root, add, app: { getPath: () => profile } };
}

test('no credential file IPC remains and cleanup is restricted to stale legacy files', t => {
  const f = fixture(t);
  for (const script of ['preload.js', 'main.js', 'main/connector-secrets.cjs'])
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', script), 'utf8'), /connectorSecrets|connector-secrets-(open|read|cancel|reopen)|openEditor|writeFileSync\(row.file/);
  cleanupLegacy(f.app, f.temp);
  assert.equal(fs.existsSync(f.root), false);
  const stale = f.add(process.pid), live = f.add(process.ppid);
  const other = path.join(path.dirname(stale), 'notes.txt');
  fs.writeFileSync(other, 'preserve');
  if (process.platform !== 'win32')
    fs.symlinkSync(path.dirname(live), path.join(f.root, 'entry-' + process.pid + '-' + '0'.repeat(32)));
  cleanupLegacy(f.app, f.temp);
  assert.equal(fs.existsSync(stale), false);
  for (const file of [live, other]) assert.ok(fs.existsSync(file));
});

test('legacy file names and template markers still block ordinary chat attachments', async t => {
  const f = fixture(t);
  const file = f.add(process.pid);
  const data = fs.readFileSync(file);
  const renamed = path.join(f.temp, 'README.txt');
  fs.writeFileSync(renamed, data);
  for (const item of [{ name: path.basename(file), data: Buffer.from('anything') },
    { name: 'README.txt', data }, { name: 'README.txt', path: renamed }]) {
    await assert.rejects(attachments.stage(f.temp, [item], { stagingDir: f.profile }), /凭据文件/);
    await assert.rejects(secretFile.assertUpload(new File([item.data || data], item.name)), /凭据文件/);
  }
  assert.equal(fs.existsSync(f.profile), false);
  await secretFile.assertUpload(new File(['ordinary'], 'README.txt'));
  assert.equal(await attachments.hasCredentialFile([{ name: 'README.txt', data: Buffer.from('ordinary') }]), false);
});
