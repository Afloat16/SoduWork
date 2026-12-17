'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const { install } = require('../main/connector-secrets.cjs');
const secretFile = require('../core/connector-secret-file');
const attachments = require('../main/pi-session/attachments');

function account(uid) {
  return { hub: 'https://example.invalid', clientId: 'device', session: Buffer.from(JSON.stringify({
    typ: 'device', uid, cid: 'device', iat: 1, exp: 9999999999 })).toString('base64url') + '.' + 'a'.repeat(64) };
}
function desktop(page = 'desk.html') {
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: {}, isDestroyed: () => false,
    getURL: () => pathToFileURL(path.resolve(__dirname, '..', page)).href,
  });
  return { sender, senderFrame: sender.mainFrame };
}
const fields = [{ key: 'X-Test', label: 'Test value' }, { key: 'second', required: false }];
function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-local-editor-'));
  const profile = path.join(temp, 'profile');
  const app = Object.assign(new EventEmitter(), { getPath: () => profile });
  const opened = [], handlers = new Map(), event = desktop();
  let identity = account('alice'), clock = 0;
  const settings = { app, temp, ipcMain: { handle: (key, fn) => handlers.set(key, fn) },
    identityOf: async () => identity, isAppComposer: sender => sender.appComposer,
    editor: async file => { opened.push(file); }, now: () => clock };
  install(settings);
  t.after(() => { app.emit('will-quit'); fs.rmSync(temp, { force: true, recursive: true }); });
  const call = (action, payload, actor = event) => handlers.get('connector-secrets-' + action)(actor, payload);
  return { event, temp, profile, opened, call, settings, open: () => call('open', { fields }),
    switch: user => { identity = account(user); }, advance: ms => { clock += ms; } };
}

test('local credential editor keeps only a handle in the page, retries missing fields and consumes exactly once', async t => {
  const f = fixture(t), result = await f.open();
  assert.deepEqual(result, { ok: true, id: result.id });
  const [file] = f.opened;
  assert.equal(fs.existsSync(f.profile), false);
  assert.ok(secretFile.named(file));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  }
  const original = fs.readFileSync(file, 'utf8');
  assert.ok(secretFile.marked(original));
  assert.equal((await f.call('read', result.id)).ok, false);
  assert.equal((await f.call('reopen', result.id)).ok, true);
  assert.deepEqual(f.opened, [file, file]);
  const filled = original.replace('X-Test=', 'X-Test=example==').replace(/\r?\n/g, '\r\n');
  fs.writeFileSync(file, filled + 'untrusted=private-test-value');
  const invalid = await f.call('read', result.id);
  assert.equal(invalid.ok, false);
  assert.doesNotMatch(JSON.stringify(invalid), /private-test-value|example==/);
  fs.writeFileSync(file, filled + 'X-Test=again');
  assert.equal((await f.call('read', result.id)).ok, false);
  fs.writeFileSync(file + '.tmp', '\ufeff' + filled, { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
  const reads = await Promise.all([f.call('read', result.id), f.call('read', result.id)]);
  assert.deepEqual(reads.filter(row => row.ok), [{ ok: true, values: { 'X-Test': 'example==' } }]);
  assert.equal(fs.existsSync(path.dirname(file)), false);
});

test('the app supplies localized, single-line template instructions', async t => {
  const f = fixture(t);
  const result = await f.call('open', { fields, locale: 'en-US' });
  const text = fs.readFileSync(f.opened[0], 'utf8');
  assert.match(text, /Enter one value per line/);
  assert.match(text, /optional/);
  assert.ok(secretFile.marked(text));
  await f.call('cancel', result.id);
});

test('credential IPC rejects foreign frames, app windows, accounts, paths and injected field names', async t => {
  const f = fixture(t);
  const app = desktop();
  app.sender.appComposer = true;
  for (const actor of [app, desktop('index.html'), desktop('foreign.html'), { ...f.event, senderFrame: {} }])
    assert.equal((await f.call('open', { fields }, actor)).ok, false);
  for (const keys of [[], ['bad\nkey'], ['same', 'same'], ['__proto__'], ['constructor'], ['a=b']])
    assert.equal((await f.call('open', { fields: keys.map(key => ({ key })) })).ok, false);
  assert.deepEqual(f.opened, []);
  const { id } = await f.open();
  for (const action of ['read', 'cancel', 'reopen']) {
    assert.equal((await f.call(action, id, desktop())).ok, false);
    assert.equal((await f.call(action, f.opened[0])).ok, false);
  }
  f.switch('bob');
  assert.equal((await f.call('read', id)).ok, false);
  assert.equal((await f.call('reopen', id)).ok, false);
  f.switch('alice');
  assert.equal((await f.call('cancel', id)).ok, true);
  assert.equal(fs.existsSync(f.opened[0]), false);
});

test('a copied header, hard link or substituted symbolic link cannot return another file', async t => {
  const f = fixture(t), first = await f.open(), second = await f.open();
  const [file, other] = f.opened;
  const contents = fs.readFileSync(other, 'utf8').replace('X-Test=', 'X-Test=another');
  fs.writeFileSync(file, contents);
  assert.equal((await f.call('read', first.id)).ok, false);
  fs.unlinkSync(file);
  fs.linkSync(other, file);
  assert.equal((await f.call('read', first.id)).ok, false);
  fs.unlinkSync(file);
  if (process.platform !== 'win32') {
    fs.symlinkSync(other, file);
    assert.equal((await f.call('read', first.id)).ok, false);
    assert.equal((await f.call('reopen', first.id)).ok, false);
  }
  assert.equal((await f.call('cancel', first.id)).ok, true);
  assert.ok(fs.existsSync(other));
  assert.equal((await f.call('cancel', second.id)).ok, true);
});

test('temporary files are removed on expiry, navigation, window destruction, restart and editor failure', async t => {
  const f = fixture(t), { id } = await f.open();
  f.advance(16 * 60 * 1000);
  assert.equal((await f.call('read', id)).ok, false);
  assert.equal(fs.existsSync(f.opened[0]), false);
  await f.open();
  f.event.sender.emit('did-start-navigation', {}, '', false, true);
  assert.equal(fs.existsSync(f.opened[1]), false);
  await f.open();
  f.event.sender.emit('destroyed');
  assert.equal(fs.existsSync(f.opened[2]), false);
  await f.open();
  install({ ...f.settings, editor: async file => { f.opened.push(file); throw Error(file); } });
  assert.equal(fs.existsSync(f.opened[3]), false);
  const failed = await f.open();
  assert.equal(failed.ok, false);
  assert.equal(failed.reason.includes(f.temp), false);
  assert.equal(fs.existsSync(f.opened[4]), false);
});

test('file names and template markers block direct uploads, renamed inputs and ordinary chat attachments', async t => {
  const f = fixture(t);
  await f.open();
  const data = fs.readFileSync(f.opened[0]);
  const renamed = path.join(f.temp, 'README.txt');
  fs.writeFileSync(renamed, data);
  for (const item of [{ name: path.basename(f.opened[0]), data: Buffer.from('anything') },
    { name: 'README.txt', data }, { name: 'README.txt', path: renamed }]) {
    await assert.rejects(attachments.stage(f.temp, [item], { stagingDir: f.profile }), /凭据文件/);
    await assert.rejects(secretFile.assertUpload(new File([item.data || data], item.name)), /凭据文件/);
  }
  assert.equal(fs.existsSync(f.profile), false);
  await secretFile.assertUpload(new File(['ordinary'], 'README.txt'));
  assert.equal(await attachments.hasCredentialFile([{ name: 'README.txt', data: Buffer.from('ordinary') }]), false);
});
