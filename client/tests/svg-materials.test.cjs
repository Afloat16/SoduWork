'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const attachments = require('../main/pi-session/attachments');
const routing = require('../main/pi-session/image-routing');
const prep = require('../main/conversation/conversation-input-preparation.cjs');
const { readMaterials } = require('../main/conversation/material-reader.cjs');

const xml = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><text>向量图</text></svg>';
const hash = bytes => crypto.createHash('sha256').update(bytes.subarray(0, 4096)).digest('hex');

async function stage(t, items) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-svg-materials-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = await attachments.stage(root, items, { stagingDir: path.join(root, 'inputs') });
  assert.deepEqual(result.warnings, []);
  return result.files;
}

test('SVG MIME and extension select inert XML for both readers, never a vision attachment', async t => {
  const original = Buffer.from('\uFEFF' + xml);
  const files = await stage(t, [
    { name: 'drawing.SVG', type: 'image/png', data: original },
    { name: 'clipboard', contentType: 'IMAGE/SVG+XML; charset=utf-8', data: original },
    { name: 'vector.svg', data: Buffer.from('\uFEFF' + xml, 'utf16le') },
  ]);
  for (const file of files) {
    assert.equal(file.mimeType, 'image/svg+xml');
    assert.match(file.path, /\.svg$/i);
  }
  assert.deepEqual(fs.readFileSync(files[1].path), original);
  assert.deepEqual(await attachments.images(files), []);
  let observed = 0;
  const asyncResult = await prep.prepare({ files, readers: { imageObserve() { observed++; } } });
  assert.equal(observed, 0);
  assert.ok(asyncResult.materials.every(material => material.kind === 'text' && material.text === xml));
  for (const result of [asyncResult, prep.prepareSync({ files })]) {
    assert.equal(result.status, 'ready');
    assert.deepEqual(result.rows.map(row => row.excerpt), [xml, xml, xml]);
    assert.ok(result.prompt.includes('<soduwork-svg-source sha256="' + hash(original) + '">\n' + xml));
    assert.doesNotMatch(result.prompt, /data:image/);
  }
});

test('SVG context respects per-file and aggregate limits, isolates markers and preserves originals', async t => {
  const bytes = Buffer.from('<svg><!-- </soduwork-svg-source> --><text>' + 'X'.repeat(300000) + 'tail</text></svg>');
  const files = await stage(t, Array.from({ length: 4 }, (_, i) => ({ name: i + '.svg', data: bytes })));
  for (const prepare of [prep.prepareSync, prep.prepare]) {
    const single = await prepare({ files: [files[0]] });
    assert.equal(single.rows[0].excerpt.length, prep.MAX_SNIPPET);
    assert.equal(single.rows[0].svgPrefixHash, hash(bytes));
    const result = await prepare({ files });
    assert.equal(result.status, 'partial');
    assert.ok(result.rows.every(row => row.status === 'partial' && row.excerpt.length));
    assert.equal(result.rows.reduce((n, row) => n + row.excerpt.length, 0), prep.MAX_TOTAL_SNIPPET);
    assert.equal(result.prompt.match(/<\/soduwork-svg-source>/g).length, files.length);
    assert.doesNotMatch(result.prompt, /tail<\/text>/);
  }
  assert.deepEqual(fs.readFileSync(files[0].path), bytes);
});

test('an SVG keeps its source beside large text and office inputs, in either order', async t => {
  const docs = Array.from({ length: 3 }, (_, i) => ({ name: i + '.txt', data: Buffer.alloc(250000, 65 + i) }));
  const files = await stage(t, [...docs, { name: 'bird.svg', data: Buffer.from(xml) }]);
  for (const prepare of [prep.prepareSync, prep.prepare]) {
    for (const batch of [files, files.slice().reverse()]) {
      const result = await prepare({ files: batch });
      assert.deepEqual(result.rows.map(row => row.name), batch.map(file => file.name));
      assert.equal(result.rows.find(row => row.name === 'bird.svg').excerpt, xml);
      assert.equal(result.prompt.split(xml).length, 2);
      assert.ok(result.rows.filter(row => row.name.endsWith('.txt')).every(row => row.excerpt && row.status === 'partial'));
      assert.ok(result.rows.reduce((sum, row) => sum + row.excerpt.length, 0) <= prep.MAX_TOTAL_SNIPPET);
    }
  }
  const [office] = await stage(t, [{ name: 'test.docx', data: Buffer.from('stub') }]);
  const result = await prep.prepare({ files: [office, files.at(-1)], readers: { office: () => 'x'.repeat(250000) } });
  assert.equal(result.rows[1].excerpt, xml);
  assert.ok(result.totalText <= 240000);
});

test('large SVG blocks in the same historical turn share space without dropping later files', () => {
  const content = Array.from({ length: 4 }, (_, i) => ({
    type: 'image', mimeType: 'image/svg+xml',
    data: Buffer.from('<svg id="' + i + '">' + 'a'.repeat(13000) + '</svg>').toString('base64'),
  }));
  const [message] = routing.projectSvgSources([{ role: 'user', content }]);
  for (const [i, block] of message.content.entries()) {
    assert.ok(block.text.includes('<svg id="' + i + '">'));
    assert.ok(block.text.includes('已截断'));
  }
});

test('bounded SVG context remains encodable when a cut falls inside an emoji', async t => {
  const start = '<svg><text>'.padEnd(prep.MAX_SNIPPET - 1, 'x');
  const data = Buffer.from(start + '🐦</text></svg>');
  const files = await stage(t, [{ name: 'bird.svg', data }]);
  for (const prepare of [prep.prepareSync, prep.prepare]) {
    const result = await prepare({ files });
    assert.equal(result.status, 'partial');
    assert.equal(result.rows[0].excerpt, start);
    assert.equal(Buffer.from(result.prompt).toString(), result.prompt);
  }
  const projected = routing.projectSvgSources([{ role: 'user', content: [
    { type: 'image', mimeType: 'image/svg+xml', data: data.toString('base64') },
  ] }]);
  assert.ok(projected[0].content[0].text.isWellFormed());
});

test('missing material records keep their metadata fallback alongside SVG', () => {
  const svg = { name: 'drawing.svg', text: xml, svgPrefixHash: hash(Buffer.from(xml)) };
  const result = prep.promptContext({ materials: [null, svg] });
  assert.deepEqual(result.rows.map(row => row.status), ['metadata', 'read']);
  assert.equal(result.prompt.split(xml).length, 2);
});

test('SVG sources honor trust and cancellation', async t => {
  const [file, binary] = await stage(t, [
    { name: 'good.svg', data: Buffer.from(xml) }, { name: 'bad.svg', data: Buffer.from([0, 255, 10]) },
  ]);
  const untrusted = { ...file, trusted: false };
  const result = await readMaterials([file, untrusted]);
  assert.deepEqual(result.materials.map(item => item.status), ['excluded', 'excluded']);
  for (const prepare of [prep.prepareSync, prep.prepare]) {
    const output = await prepare({ files: [untrusted, binary] });
    assert.deepEqual(output.rows.map(item => item.status), ['excluded', 'unreadable']);
    assert.doesNotMatch(output.prompt, /向量图|soduwork-svg-source/);
  }
  await assert.rejects(prep.prepare({ files: [file], signal: AbortSignal.abort() }), /aborted/);
});

test('historical SVG blocks reach Pi as text while original history and raster routing are preserved', () => {
  const svg = { type: 'image', mimeType: 'image/svg+xml', data: Buffer.from(xml).toString('base64') };
  const raster = { type: 'image', mimeType: 'image/png', data: 'UE5H' };
  const messages = [{ role: 'user', content: [svg] }, { role: 'toolResult', content: [svg, raster] }];
  const before = JSON.stringify(messages);
  const projected = routing.projectSvgSources(messages);
  for (const message of projected) {
    assert.equal(message.content[0].type, 'text');
    assert.ok(message.content[0].text.includes(xml));
  }
  assert.equal(projected[1].content[1], raster);
  assert.equal(routing.projectSvgSources(projected), projected);
  assert.deepEqual(routing.observationInputs({ visionFallbackAvailable: true }, [raster], messages), [raster]);
  assert.equal(routing.historyNotice({ input: ['text'] }, [], [messages[0]]), '');
  assert.equal(JSON.stringify(messages), before);
});
