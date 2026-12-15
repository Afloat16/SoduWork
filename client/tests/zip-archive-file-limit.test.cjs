'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const archive = require('../main/conversation/zip-archive');
const { createPickFolderHandler } = require('../main/pi-session/mate-message-ipc');

function fixture(t, count) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-zip-count-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const expected = [];
  for (let index = 0; index < count; index++) {
    const name = (index % 2 ? 'nested/' : '') + String(index).padStart(4, '0') + '.txt';
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), String(index));
    expected.push(name);
  }
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules', 'ignored.js'), 'ignored');
  fs.writeFileSync(path.join(root, '.DS_Store'), 'ignored');
  fs.mkdirSync(path.join(root, 'empty'));
  return { root, expected: expected.sort() };
}

function names(data) {
  const footer = data.length - 22;
  assert.equal(data.readUInt32LE(footer), 0x06054b50);
  const result = [];
  let position = data.readUInt32LE(footer + 16);
  for (let index = 0; index < data.readUInt16LE(footer + 10); index++) {
    assert.equal(data.readUInt32LE(position), 0x02014b50);
    const length = data.readUInt16LE(position + 28);
    result.push(data.toString('utf8', position + 46, position + 46 + length));
    position += 46 + length + data.readUInt16LE(position + 30) + data.readUInt16LE(position + 32);
  }
  assert.equal(position, footer);
  return result.sort();
}

for (const count of [499, 500]) {
  test(`folder exports retain all ${count} shareable files through both encoders`, async t => {
    const { root, expected } = fixture(t, count);
    const sync = archive.createZip(root);
    assert.equal(sync.files, count);
    assert.deepEqual(names(sync.data), expected);
    const worker = await archive.createZipAsync(root);
    assert.equal(worker.files, count);
    assert.deepEqual(names(Buffer.from(worker.base64, 'base64')), expected);
  });
}

test('the native folder picker accepts 500 files and rejects 501 without a partial attachment', async t => {
  const { root, expected } = fixture(t, 500);
  const handler = createPickFolderHandler({ BrowserWindow: { fromWebContents: () => null },
    dialog: { showOpenDialog: async () => ({ filePaths: [root] }) }, shareArchive: archive });
  const accepted = await handler({ sender: {} });
  assert.equal(accepted.ok, true, accepted.reason);
  assert.equal(accepted.files, 500);
  assert.deepEqual(names(Buffer.from(accepted.data, 'base64')), expected);
  fs.writeFileSync(path.join(root, 'one-more.txt'), '501st shareable file');
  assert.throws(() => archive.createZip(root), /Too many files/);
  await assert.rejects(archive.createZipAsync(root), /Too many files/);
  const refused = await handler({ sender: {} });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /Too many files/);
  assert.equal(refused.data, undefined);
});
