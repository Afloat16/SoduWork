'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { readMaterials } = require('../main/conversation/material-reader.cjs');
const preparation = require('../main/conversation/conversation-input-preparation.cjs');

function encoded(text, endian) {
  const bytes = Buffer.from('\uFEFF' + text, 'utf16le');
  return endian === 'be' ? bytes.swap16() : bytes;
}
function source(t, name, bytes) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'material-utf16-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, name);
  fs.writeFileSync(file, bytes);
  return file;
}

for (const endian of ['le', 'be']) {
  test(`UTF-16${endian.toUpperCase()} material reaches both prompt preparation paths as Unicode`, async t => {
    const text = '规则,名称\r\n第一步,Café 🙂\r\n第二步,完成';
    const bytes = encoded(text, endian), file = source(t, 'instructions.csv', bytes);
    const input = { files: [{ name: 'instructions.csv', path: file }] };
    const result = await preparation.prepare(input);
    assert.equal(result.materials[0].text, text);
    assert.equal(result.materials[0].status, 'read');
    assert.equal(result.materials[0].bytes, bytes.length);
    assert.equal(result.materials[0].hash, crypto.createHash('sha256').update(bytes).digest('hex'));
    assert.equal(result.materials[0].sourceRanges.length, 3);
    assert.equal(result.totalText, text.length);
    assert.equal(result.rows[0].excerpt, text);
    assert.ok(result.prompt.includes(text));
    assert.equal(preparation.prepareSync(input).rows[0].excerpt, text);
  });

  test(`UTF-16${endian.toUpperCase()} byte truncation keeps only complete characters and a full-source digest`, async t => {
    const bytes = encoded('甲🙂乙\n末尾', endian), file = source(t, 'notes.txt', bytes);
    for (const limit of [5, 6, 7]) {
      const result = await readMaterials([{ name: 'notes.txt', stagedPath: file }], { maxFileBytes: limit });
      const item = result.materials[0];
      assert.equal(item.status, 'partial');
      assert.equal(item.text, '甲');
      assert.equal(item.bytes, bytes.length);
      assert.equal(item.hash, crypto.createHash('sha256').update(bytes).digest('hex'));
      assert.equal(item.sourceRanges[0].end, 1);
    }
  });
}

test('mixed UTF-16 and UTF-8 materials share the existing decoded-text budget', async t => {
  const one = source(t, 'one.txt', encoded('甲乙丙丁', 'le'));
  const two = source(t, 'two.txt', Buffer.from('second'));
  const result = await readMaterials([
    { name: 'one.txt', stagedPath: one }, { name: 'two.txt', stagedPath: two },
  ], { maxTotalText: 6 });
  assert.deepEqual(result.materials.map(item => item.text), ['甲乙丙丁', 'se']);
  assert.deepEqual(result.materials.map(item => item.status), ['read', 'partial']);
  assert.equal(result.totalText, 6);
});

test('UTF-16 decoding preserves characters across the actual 64 KiB read boundary', async t => {
  const text = 'a'.repeat(32766) + '🙂\n中文';
  const bytes = encoded(text, 'be'), file = source(t, 'boundary.log', bytes);
  const result = await readMaterials([{ name: 'boundary.log', stagedPath: file }]);
  assert.equal(result.materials[0].text, text);
  assert.equal(result.materials[0].status, 'read');
  assert.equal(result.materials[0].sourceRanges[1].end, text.length);
});
