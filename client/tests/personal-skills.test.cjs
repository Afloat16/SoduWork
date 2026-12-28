'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createEntriesSync } = require('../main/conversation/zip-archive');
const { create } = require('../main/conversation/personal-skills.cjs');
const { read } = require('../main/pi-session/skill-package-candidate');
const auth = require('../main/device-auth-request');

function account(uid = 'owner', clientId = 'desktop', hub = 'https://test.invalid', nonce = 0) {
  const claims = Buffer.from(JSON.stringify({ typ: 'device', cid: clientId, uid, nonce })).toString('base64url');
  return { clientId, hub, session: claims + '.synthetic' };
}
function fixture(t) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-device-skill-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const app = { getPath: key => { assert.equal(key, 'userData'); return profile; } };
  const open = (identity = account(), options = {}) => create({ app, identity, ...options });
  return { profile, app, open, store: open() };
}

const name = 'image-beautify';
const notes = (title = name) => '---\nname: ' + title + '\ndescription: 整理图片\n---\n\nUse assets.\n';
const zip = (extra = {}, prefix = '', root = notes()) =>
  createEntriesSync(Object.entries({ 'SKILL.md': root, ...extra })
    .map(([entry, data]) => ({ name: prefix + entry, bytes: Buffer.from(data) })));
const createInput = { name, description: '测试：Week "1"\nnew line', instructions: 'Summarize the images.' };
const checksum = (store, bytes) => store.preflight(bytes).skill.checksum;

test('the full local review and install flow never fetches, executes, or exposes a path', t => {
  const { store, profile, open } = fixture(t);
  const fetch = t.mock.method(global, 'fetch', () => { throw Error('Unexpected network request'); });
  const sentinel = path.join(profile, 'script-ran');
  const image = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const data = zip({
    'assets/图像.png': image, 'references/説明.md': '节'.repeat(65535) + '🌟完成',
    'scripts/run.cjs': 'require("node:fs").writeFileSync(' + JSON.stringify(sentinel) + ', "ran")',
    'file.bin': Buffer.from([0, 1, 2]),
  }, '导出/');
  const result = store.preflight(Uint8Array.from(data), 'image-beautify.skill');
  assert.equal(result.ok, true);
  assert.equal(result.skill.filename, 'image-beautify.skill');
  assert.equal(result.skill.name, name);
  assert.equal(result.skill.fileCount, 5);
  assert.equal(result.skill.hasScripts, true);
  assert.equal(result.checks.find(item => item.key === 'scripts').ok, false);
  assert.deepEqual(result.skill.resourceKinds, ['scripts', 'references', 'assets']);
  assert.equal(result.files[0].path, 'SKILL.md');
  assert.deepEqual(fs.readdirSync(profile), []);
  assert.equal(store.preview(data, 'SKILL.md').text, notes());
  const text = store.preview(data, 'references/説明.md');
  assert.equal(text.totalCharacters, 65538);
  assert.equal(text.nextOffset, 65536);
  assert.equal(text.text.endsWith('🌟'), true);
  assert.equal(store.preview(data, 'references/説明.md', text.nextOffset).text, '完成');
  const picture = store.preview(data, 'assets/图像.png');
  assert.equal(picture.base64, image.toString('base64'));
  assert.equal(picture.mediaType, 'image/png');
  assert.equal(store.preview(data, 'file.bin').kind, 'binary');
  assert.throws(() => store.preview(data, '../SKILL.md'));
  assert.deepEqual(store.list(), { skills: [], enabled: [] });
  const hash = result.skill.checksum;
  result.files[0].path = 'poisoned';
  assert.equal(store.preflight(data).files[0].path, 'SKILL.md');
  const installed = store.install(data, hash);
  assert.equal(installed.enabled, true);
  assert.equal(installed.skill.checksum, hash);
  const catalog = open().list();
  assert.deepEqual(catalog.enabled, [name]);
  assert.equal(catalog.skills[0].path, undefined);
  assert.equal(catalog.skills[0].deviceOnly, true);
  assert.equal(catalog.skills[0].sourceKey, 'device-personal');
  assert.equal(catalog.skills[0].scope, 'personal');
  assert.equal(catalog.skills[0].canShare, false);
  assert.equal(catalog.skills[0].canDelete, true);
  assert.equal(store.details(name).files.length, 5);
  assert.equal(store.content(name, hash, 'SKILL.md').text, notes());
  assert.deepEqual(store.download(name, hash, 'assets/图像.png'), image);
  assert.equal(checksum(store, store.download(name, hash)), hash);
  assert.throws(() => store.download(name, hash, '../index.json'));
  assert.throws(() => store.content(name, 'unreviewed', 'SKILL.md'));
  const { path: dir } = store.runtime([name])[0];
  assert.equal(path.relative(profile, dir).split(path.sep)[0], 'personal-skills');
  assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), notes());
  assert.equal(fs.existsSync(path.join(profile, 'skills')), false);
  assert.equal(fs.existsSync(sentinel), false);
  assert.equal(fetch.mock.callCount(), 0);
});

test('personal-skill IPC lists only for the trusted desktop frame and the current owner', t => {
  const { app, store } = fixture(t);
  store.createSkill(createInput);
  let identity = account(), handle;
  const owner = { uid: 'owner', clientId: identity.clientId, hub: identity.hub };
  require('../main/personal-skill-ipc.cjs').install({ app, identityOf: () => identity,
    ipcMain: { handle(channel, callback) {
      assert.equal(channel, 'personal-skill');
      handle = callback;
    } } });
  const desk = require('node:url').pathToFileURL(path.resolve(__dirname, '../desk.html'));
  const sender = { mainFrame: {}, getURL: () => desk.href, isDestroyed: () => false };
  const event = { sender, senderFrame: sender.mainFrame };
  const list = source => handle(source, 'list', {}, owner);
  assert.deepEqual(list(event), store.list());
  assert.throws(() => list({ sender, senderFrame: {} }), /无权访问/);
  const remote = { ...sender, getURL: () => 'https://untrusted.invalid' + desk.pathname };
  assert.throws(() => list({ sender: remote, senderFrame: remote.mainFrame }), /无权访问/);
  for (const next of [account('other'), account('owner', 'other'), account('owner', 'desktop', 'https://other.invalid')]) {
    identity = next;
    assert.throws(() => list(event), /账号或设备已切换/);
  }
});

test('the signed-in owner, device, and Hub isolate the catalog across sessions and logout', t => {
  const { store, open } = fixture(t);
  assert.throws(() => open({}));
  assert.throws(() => open({ ...account(), clientId: 'unknown' }));
  assert.throws(() => open(account('')));
  const installed = store.createSkill(createInput);
  assert.equal(installed.enabled, true);
  assert.equal(store.details(name).description, createInput.description);
  assert.throws(() => store.createSkill(createInput), /同名/);
  const renewed = open(account('owner', 'desktop', 'https://test.invalid/', 123));
  assert.equal(renewed.revision(), store.revision());
  assert.deepEqual(renewed.list().enabled, [name]);
  for (const identity of [account('other'), account('owner', 'other'),
    account('owner', 'desktop', 'https://other.invalid')]) {
    const other = open(identity);
    assert.deepEqual(other.runtime(), []);
    assert.throws(() => other.details(name));
    assert.throws(() => other.download(name, installed.skill.checksum));
    assert.throws(() => other.remove(name, installed.skill.checksum));
  }
  const signal = new AbortController();
  t.after(() => auth.setRequestAdmission(null));
  auth.setRequestAdmission(() => ({ signal: signal.signal }));
  const prior = open();
  signal.abort();
  assert.throws(() => prior.list());
  assert.throws(() => prior.preflight(zip()));
  assert.throws(() => prior.remove(name, installed.skill.checksum));
});

test('checksums bind review, explicit replacement, enablement and removal', t => {
  const { store, open } = fixture(t);
  const first = zip(), updated = zip({ 'references/readme.md': 'New notes' });
  const one = checksum(store, first), two = checksum(store, updated);
  assert.notEqual(one, two);
  assert.equal(checksum(store, zip({}, 'v1/')), one);
  assert.throws(() => store.install(first));
  assert.throws(() => store.install(updated, one));
  const initial = store.install(first, one);
  const before = store.revision();
  assert.equal(store.runtime(['unselected']).length, 0);
  assert.equal(store.runtime(new Set([name]))[0].installed, true);
  assert.deepEqual(store.setEnabled([]).enabled, []);
  assert.notEqual(store.revision(), before);
  assert.equal(open().runtime()[0].enabled, false);
  assert.deepEqual(store.setEnabled([name]).enabled, [name]);
  assert.throws(() => store.install(updated, two));
  assert.throws(() => store.install(updated, two, two));
  assert.throws(() => store.remove(name, two));
  assert.equal(store.list().skills[0].checksum, initial.skill.checksum);
  const stalePath = store.runtime()[0].path;
  assert.equal(store.install(updated, two, one).skill.checksum, two);
  assert.equal(fs.existsSync(stalePath), false);
  assert.throws(() => store.download(name, one));
  assert.throws(() => store.remove(name, one));
  const current = store.runtime()[0].path;
  assert.deepEqual(store.remove(name, two), { ok: true });
  assert.equal(fs.existsSync(current), false);
  assert.deepEqual(open().runtime(), []);
});

test('a stale preference view only updates the local skills it displayed', t => {
  const { store, open } = fixture(t);
  store.createSkill(createInput);
  const visible = store.list().enabled;
  open().createSkill({ ...createInput, name: 'newer' });
  assert.deepEqual(store.setEnabled([], visible).enabled, ['newer']);
  assert.deepEqual(store.setEnabled([name], []).enabled, ['newer']);
  assert.deepEqual(store.setEnabled([name], visible).enabled, [name, 'newer']);
  assert.throws(() => store.setEnabled([], [null]));
  assert.deepEqual(store.setEnabled([]).enabled, []);
});

test('a failed atomic publication leaves the prior version selected and no staging folder', t => {
  const { store } = fixture(t);
  const initial = store.createSkill(createInput);
  const first = store.runtime()[0];
  const updated = zip(), two = checksum(store, updated);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    if (path.basename(dest) === 'index.json') throw Error('simulated write error');
    return rename(src, dest);
  });
  assert.throws(() => store.install(updated, two, initial.skill.checksum), /simulated/);
  assert.equal(store.runtime()[0].path, first.path);
  assert.equal(store.details(name).checksum, first.checksum);
  assert.deepEqual(fs.readdirSync(path.dirname(path.dirname(first.path))).sort(), [first.checksum, 'index.json'].sort());
});

test('reserved skills cannot be shadowed by importing or creating a package', t => {
  const { open } = fixture(t);
  const store = open(account(), { reservedNames: ['company-only'] });
  for (const reserved of ['browser-use', 'computer-use', 'office', 'officecli', 'mcp-tools', 'skill-studio', 'company-only']) {
    const data = zip({}, '', notes(reserved));
    const preview = store.preflight(data);
    assert.equal(preview.ok, true);
    assert.equal(preview.skill.builtIn, true);
    assert.equal(store.preview(data, 'SKILL.md').text, notes(reserved));
    assert.throws(() => store.install(data, preview.skill.checksum), /覆盖/);
    assert.throws(() => store.createSkill({ ...createInput, name: reserved }), /覆盖/);
  }
  assert.throws(() => store.createSkill({ ...createInput, name: '../private' }));
  assert.throws(() => store.createSkill({ ...createInput, name: 'aux' }));
  assert.throws(() => store.createSkill({ ...createInput, instructions: '' }));
  assert.throws(() => store.createSkill({ ...createInput, instructions: 'a'.repeat(100001) }));
  assert.equal(store.revision(), '');
});

test('review rejects malformed archives before extracting anything', t => {
  const { store, profile } = fixture(t);
  for (const file of ['../secret', '/absolute', 'a\\b', 'x:stream', 'NUL.txt', '.ready',
    'trailing.', 'a/b ', 'dir//bad', 'x/'.repeat(33) + 'deep', 'nested/SKILL.md']) {
    assert.throws(() => store.preflight(zip({ [file]: 'data' })), undefined, file);
  }
  for (const files of [{ A: 'one', a: 'two' }, { A: 'one', 'a/b': 'two' },
    { 'a/b': 'one', a: 'two' }, { 'd/e': 'one', 'D/f': 'two' },
    { 'é': 'one', 'e\u0301': 'two' }]) assert.throws(() => store.preflight(zip(files)));
  assert.throws(() => store.preflight(zip({}, '', 'no frontmatter')));
  assert.throws(() => store.preflight(zip({}, '', notes('Bad Name'))));
  assert.throws(() => store.preflight(zip({}, '', notes('x'.repeat(65)))));
  assert.throws(() => store.preflight(new Uint8Array(10 * 1024 * 1024 + 1)));
  assert.throws(() => store.preflight(zip(Object.fromEntries(Array.from({ length: 300 }, (_, i) => ['item-' + i, 'x'])))));
  const damaged = (change) => {
    const bytes = zip(), directory = bytes.readUInt32LE(bytes.length - 6);
    change(bytes, directory);
    assert.throws(() => store.preflight(bytes));
    return bytes;
  };
  damaged((data, dir) => data.writeUInt32LE(0xa1ff0000, dir + 38));
  damaged((data, dir) => data.writeUInt32LE(0x11ff0000, dir + 38));
  damaged((data, dir) => data.writeUInt32LE(30 * 1024 * 1024 + 1, dir + 24));
  damaged((data, dir) => data.writeUInt16LE(1, dir + 8));
  damaged(data => { data[30] ^= 1; });
  damaged(data => { data[14] ^= 1; });
  const crc = damaged((data, dir) => { data[14] ^= 1; data[dir + 16] ^= 1; });
  assert.equal(read(crc).name, name);
  assert.deepEqual(fs.readdirSync(profile), []);
});

test('catalog refresh rechecks same-tick writes even when the next lookup comes much later', t => {
  const { store } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const data = zip({ 'scripts/task.py': 'original' });
  store.install(data, checksum(store, data));
  const file = path.join(store.runtime()[0].path, 'scripts', 'task.py');
  const first = fs.lstatSync(file, { bigint: true });
  // Model two writes in a single filesystem tick. Keep actual file reads intact.
  for (const method of ['lstatSync', 'fstatSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (...args) => {
      const stat = original(...args);
      return stat.dev === first.dev && stat.ino === first.ino ? first : stat;
    });
  }
  fs.writeFileSync(file, 'modified');
  now = Number(first.ctimeMs) + 60000;
  assert.equal(store.runtime([name], { cached: true })[0].installed, false);
  assert.equal(store.runtime()[0].path, '');
});

test('stable catalog entries still reuse digests while explicit requests reread files', t => {
  const { store } = fixture(t);
  const data = zip();
  store.install(data, checksum(store, data));
  const later = Date.now() + 60000;
  t.mock.method(Date, 'now', () => later);
  const digest = t.mock.method(require('../main/conversation/metadata-snapshot.cjs'), 'digest');
  assert.equal(store.runtime()[0].installed, true);
  assert.equal(store.runtime()[0].installed, true);
  assert.equal(digest.mock.callCount(), process.platform === 'win32' ? 2 : 1);
  assert.equal(store.runtime([name])[0].installed, true);
  assert.equal(digest.mock.callCount(), process.platform === 'win32' ? 3 : 2);
});

test('a changed file cannot enter the runtime or be previewed as the reviewed version', t => {
  const { store } = fixture(t);
  const data = zip({ 'scripts/task.py': 'original' }), hash = checksum(store, data);
  store.install(data, hash);
  const dir = store.runtime()[0].path;
  fs.writeFileSync(path.join(dir, 'scripts', 'task.py'), 'modified');
  for (const row of [store.runtime()[0], store.runtime([name])[0], store.runtime([name], { cached: true })[0]]) {
    assert.equal(row.name, name);
    assert.equal(row.path, '');
    assert.equal(row.installed, false);
  }
  assert.throws(() => store.details(name));
  assert.throws(() => store.download(name, hash));
  assert.throws(() => store.content(name, hash, 'SKILL.md'));
  store.remove(name, hash);
  assert.equal(fs.readFileSync(path.join(dir, 'scripts', 'task.py'), 'utf8'), 'modified');
  const owner = path.dirname(path.dirname(dir));
  const backups = () => fs.readdirSync(owner).filter(entry => entry.startsWith('.backup-'))
    .map(entry => fs.readFileSync(path.join(owner, entry, name, 'scripts', 'task.py'), 'utf8')).sort();
  store.install(data, hash);
  assert.equal(store.content(name, hash, 'scripts/task.py').text, 'original');
  assert.deepEqual(backups(), ['modified']);
  fs.writeFileSync(path.join(dir, 'scripts', 'task.py'), 'edited again');
  store.remove(name, hash);
  store.install(data, hash);
  assert.deepEqual(backups(), ['edited again', 'modified']);
  assert.deepEqual(store.runtime().map(item => item.path), [dir]);
});

for (const stage of ['publication', 'index']) {
  test('reinstall restores a modified copy after failed ' + stage, t => {
    const { store } = fixture(t);
    const data = zip(), hash = checksum(store, data);
    store.install(data, hash);
    const dir = store.runtime()[0].path;
    const owner = path.dirname(path.dirname(dir));
    fs.writeFileSync(path.join(dir, 'SKILL.md'), 'local changes');
    store.remove(name, hash);
    const current = store.createSkill(createInput).skill.checksum;
    const before = fs.readdirSync(owner).sort();
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (src, dest) => {
      if (stage === 'publication' ? src.includes('.install-') : path.basename(dest) === 'index.json')
        throw Error('simulated failure');
      return rename(src, dest);
    });
    assert.throws(() => store.install(data, hash, current), /simulated failure/);
    assert.equal(store.details(name).checksum, current);
    assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), 'local changes');
    assert.deepEqual(fs.readdirSync(owner).sort(), before);
  });
}

test('directory links cannot redirect installation or reads', t => {
  const { store, profile } = fixture(t);
  const elsewhere = path.join(profile, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const root = path.join(profile, 'personal-skills');
  fs.symlinkSync(elsewhere, root, 'junction');
  assert.throws(() => store.createSkill(createInput));
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  fs.unlinkSync(root);
  store.createSkill(createInput);
  const dir = store.runtime()[0].path;
  fs.mkdirSync(path.join(dir, 'extra'));
  fs.symlinkSync(elsewhere, path.join(dir, 'extra', 'link'), 'junction');
  assert.throws(() => store.details(name));
  assert.equal(store.runtime()[0].installed, false);
  store.remove(name, store.list().skills[0].checksum);
  assert.throws(() => store.createSkill(createInput));
  assert.equal(fs.lstatSync(path.join(dir, 'extra', 'link')).isSymbolicLink(), true);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});
