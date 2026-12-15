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

for (const endian of ['le', 'be']) {
  test(`UTF-16${endian.toUpperCase()} character budgets retain whole surrogate pairs and original source evidence`, async t => {
    const prefix = '甲'.repeat(11999), text = prefix + '🙂乙';
    const bytes = encoded(text, endian), file = source(t, 'bounded.txt', bytes);
    for (const [limit, expected] of [[12000, prefix], [12001, prefix + '🙂'], [12002, text]]) {
      const result = await readMaterials([{ name: 'bounded.txt', stagedPath: file }], { maxTotalText: limit });
      const item = result.materials[0];
      assert.equal(item.text.length, expected.length);
      assert.equal(item.text, expected);
      assert.ok(item.text.isWellFormed());
      assert.equal(result.totalText, expected.length);
      assert.equal(item.status, limit < text.length ? 'partial' : 'read');
      assert.equal(item.sourceRanges[0].end, expected.length);
      assert.equal(item.bytes, bytes.length);
      assert.equal(item.hash, crypto.createHash('sha256').update(bytes).digest('hex'));
    }
  });

  test(`UTF-16${endian.toUpperCase()} sync and async excerpts never split a decoded emoji`, async t => {
    const prefix = '甲'.repeat(11999), file = source(t, 'excerpt.txt', encoded(prefix + '🙂乙', endian));
    const input = { files: [{ name: 'excerpt.txt', path: file }] };
    for (const result of [preparation.prepareSync(input), await preparation.prepare(input)]) {
      assert.equal(result.rows[0].excerpt.length, 11999);
      assert.equal(result.rows[0].excerpt, prefix);
      assert.ok(result.rows[0].excerpt.isWellFormed());
      assert.ok(result.prompt.isWellFormed());
    }
  });

  test(`UTF-16${endian.toUpperCase()} unused character budget remains available to later materials`, async t => {
    const prefix = '甲'.repeat(11999);
    const first = source(t, 'first.txt', encoded(prefix + '🙂乙', endian));
    const second = source(t, 'second.txt', encoded('后', endian));
    const result = await readMaterials([
      { name: 'first.txt', stagedPath: first }, { name: 'second.txt', stagedPath: second },
    ], { maxTotalText: 12000 });
    assert.deepEqual(result.materials.map(item => item.text.length), [11999, 1]);
    assert.deepEqual(result.materials.map(item => item.text), [prefix, '后']);
    assert.equal(result.totalText, 12000);
    assert.ok(result.text.isWellFormed());
  });

  test(`UTF-16${endian.toUpperCase()} both preparation paths charge the shared budget for retained text`, async t => {
    for (const thirdLength of [11998, 11999]) {
      const contents = ['甲'.repeat(12000), '乙'.repeat(12000), '丙'.repeat(thirdLength), '🙂丁', '后'];
      const files = contents.map((value, index) => {
        const name = `shared-${thirdLength}-${index}.txt`;
        return { name, path: source(t, name, encoded(value, endian)) };
      });
      for (const result of [preparation.prepareSync({ files }), await preparation.prepare({ files })]) {
        const excerpts = result.rows.map(row => row.excerpt);
        assert.deepEqual(excerpts.slice(0, 3), contents.slice(0, 3));
        assert.deepEqual(excerpts.slice(3), thirdLength === 11998 ? ['🙂', ''] : ['', '后']);
        assert.equal(excerpts.reduce((sum, value) => sum + value.length, 0), preparation.MAX_TOTAL_SNIPPET);
        assert.ok(excerpts.every(value => value.isWellFormed()));
        assert.ok(result.prompt.isWellFormed());
      }
    }
  });
}

test('material text bounds leave existing unpaired code units and complete boundary pairs unchanged', () => {
  const prefix = '甲'.repeat(11999);
  for (const [tail, expected] of [['\ud83dX', '\ud83d'], ['\udc42X', '\udc42'], ['乙🙂', '乙']]) {
    const result = preparation.promptContext({ materials: [{ name: 'given.txt', text: prefix + tail }] });
    assert.equal(result.rows[0].excerpt, prefix + expected);
  }
  const whole = '甲'.repeat(11998) + '🙂';
  assert.equal(preparation.promptContext({ materials: [{ name: 'whole.txt', text: whole }] }).rows[0].excerpt, whole);
});

test('external material readers share whole-character bounds and retain their source hashes', async t => {
  const prefix = '甲'.repeat(11999), text = prefix + '🙂乙';
  for (const extension of ['pdf', 'docx']) {
    const bytes = Buffer.from('synthetic reader input'), file = source(t, `reader.${extension}`, bytes);
    const result = await readMaterials([{ name: `reader.${extension}`, stagedPath: file }], {
      maxTotalText: 12000, readers: { pdf: () => text, office: () => text },
    });
    const item = result.materials[0];
    assert.equal(item.text.length, 11999);
    assert.equal(item.text, prefix);
    assert.equal(result.totalText, prefix.length);
    assert.equal(item.bytes, bytes.length);
    assert.equal(item.hash, crypto.createHash('sha256').update(bytes).digest('hex'));
    assert.ok(item.text.isWellFormed());
  }
});
