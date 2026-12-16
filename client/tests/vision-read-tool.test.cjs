'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { pathToFileURL } = require('node:url');
const vision = require('../main/pi-session/vision');
const reader = require('../main/pi-session/vision-read-tool');
const png = 'iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAKklEQVR4nGP8z0AdwEQlcxhGDSIMRsOIMBgNI8JgNIwIg9EwIgwGXxgBAHuqAS9ARg1/AAAAAElFTkSuQmCC';

test('real SDK file reads preserve native pixels and use real observations for text-only models, including model switches', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-vision-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sdk = await import(pathToFileURL(path.resolve(__dirname, '../node_modules/@earendil-works/pi-coding-agent/dist/index.js')).href);
  fs.writeFileSync(path.join(root, 'picture.png'), Buffer.from(png, 'base64'));
  fs.writeFileSync(path.join(root, 'notes.txt'), 'Ordinary text');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg">\n<text>Vector XML</text>\n</svg>';
  fs.writeFileSync(path.join(root, 'vector.svg'), svg);
  let model = { imageRouting: 'native', input: ['text', 'image'] }, calls = 0;
  const original = vision.analyze;
  t.after(() => { vision.analyze = original; });
  vision.analyze = async (_identity, images, _prompt, _timeout, _fetch, options) => {
    calls++;
    assert.equal(images.length, 1);
    assert.equal(images[0].mimeType, 'image/png');
    assert.ok(options.signal);
    return { ok: true, model: 'configured-vision', imageCount: 1, observation: { summary: 'Image observed' } };
  };
  const tool = reader.create(sdk, root, {}, () => model);
  const read = file => tool.execute('read-' + file, { path: file }, new AbortController().signal, undefined, { model });
  const native = await read('picture.png');
  assert.deepEqual((await read('vector.svg')).content, [{ type: 'text', text: svg }]);
  assert.equal(calls, 0);
  assert.equal(native.content.filter(x => x.type === 'image').length, 1);
  assert.doesNotMatch(JSON.stringify(native), /does not support images/);
  model = { imageRouting: 'vision-fallback', input: ['text'] };
  const text = await read('notes.txt');
  assert.deepEqual((await read('vector.svg')).content, [{ type: 'text', text: svg }]);
  const line = await tool.execute('svg-range', { path: 'vector.svg', offset: 2, limit: 1 });
  assert.match(line.content[0].text, /^<text>Vector XML<\/text>/);
  assert.doesNotMatch(line.content[0].text, /<svg|<\/svg>/);
  assert.equal(calls, 0);
  assert.match(text.content[0].text, /Ordinary text/);
  for (const capabilities of [{ input: ['text'] }, { input: ['text', 'image'] },
    { imageRouting: 'vision-fallback', input: ['text'], visionFallbackAvailable: false }]) {
    model = capabilities;
    await assert.rejects(read('picture.png'), /原图已保留.*未自动更换模型/);
    assert.equal(calls, 0, 'unconfigured adapter must never be called');
  }
  model = { imageRouting: 'vision-fallback', input: ['text'], visionFallbackAvailable: true };
  const fallback = await read('picture.png');
  assert.equal(calls, 1);
  assert.equal(fallback.content.filter(x => x.type === 'image').length, 0);
  assert.match(fallback.content[0].text, /configured-vision/);
  assert.match(fallback.content[0].text, /Image observed/);
  assert.doesNotMatch(fallback.content[0].text, /does not support images|omitted/);
  vision.analyze = async () => ({ ok: false, reason: 'Vision service unavailable' });
  await assert.rejects(read('picture.png'), /Vision service unavailable/);
  model = { imageRouting: 'native', input: ['text', 'image'] };
  assert.equal((await read('picture.png')).content.filter(x => x.type === 'image').length, 1);
});

test('Pi reads large single-line SVGs in resumable pages in UTF-8 and both UTF-16 byte orders', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-read-svg-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sdk = await import(pathToFileURL(path.resolve(__dirname, '../node_modules/@earendil-works/pi-coding-agent/dist/index.js')).href);
  const tool = reader.create(sdk, path.join(root, 'not-the-active-directory'), {}, () => ({ input: ['text'] }));
  assert.equal(tool.parameters.properties.svgByteOffset.type, 'integer');
  const read = (args, signal) => tool.execute('svg-page', args, signal, undefined, { cwd: root });
  const xml = '<svg xmlns="http://www.w3.org/2000/svg"><text>' + 'a'.repeat(32715) + '小鸟🐦'.repeat(13000) + '</text></svg>';
  for (const [name, raw] of [
    ['bird.svg', Buffer.from(xml)],
    ['utf8-bom.svg', Buffer.from('\uFEFF' + xml)],
    ['utf16-le.SVG', Buffer.from('\uFEFF' + xml, 'utf16le')],
    ['utf16-be.svg', Buffer.from('\uFEFF' + xml, 'utf16le').swap16()],
  ]) {
    fs.writeFileSync(path.join(root, name), raw);
    let joined = '', offset = 0, pages = 0;
    do {
      const result = await read({ path: '@' + name, svgByteOffset: offset });
      const text = result.content[0].text;
      assert.equal(result.structuredContent, text);
      assert.doesNotMatch(text, /\0|�|Use bash/);
      assert.ok(Buffer.byteLength(text) <= sdk.DEFAULT_MAX_BYTES);
      const more = /\n\n\[Partial SVG source\. Continue with svgByteOffset=(\d+).*\]$/.exec(text);
      joined += more ? text.slice(0, more.index) : text;
      assert.ok(++pages < 8);
      if (!more) break;
      assert.ok(Number(more[1]) > offset && Number(more[1]) < raw.length);
      offset = Number(more[1]);
    } while (true);
    assert.ok(pages >= 3);
    assert.equal(joined, xml);
    assert.deepEqual(fs.readFileSync(path.join(root, name)), raw);
  }
  const multiline = '<svg>\r\n<text>蓝鸟</text>\r\n</svg>';
  fs.writeFileSync(path.join(root, 'multi.svg'), Buffer.from('\uFEFF' + multiline, 'utf16le'));
  const selected = (await read({ path: 'multi.svg', offset: 2, limit: 1 })).content[0].text;
  assert.match(selected, /^<text>蓝鸟<\/text>/);
  assert.doesNotMatch(selected, /<\/?svg>/);
  await assert.rejects(read({ path: 'multi.svg', offset: 9 }), /beyond end/);
  await assert.rejects(read({ path: 'multi.svg', svgByteOffset: 3 }), /byte offset/);
  await assert.rejects(read({ path: 'multi.svg', svgByteOffset: 4, offset: 2 }), /read range/);
  await assert.rejects(read({ path: 'multi.svg' }, AbortSignal.abort()), /aborted/i);
  await assert.rejects(read({ path: 'missing.svg' }), /ENOENT/);
  await assert.rejects(read({ path: 'missing.txt', svgByteOffset: 4 }), /requires an SVG/);
});

test('cancelling image observation cancels its network request and does not send later batches', async () => {
  const abort = new AbortController();
  let calls = 0;
  const pending = vision.analyze({ hub: 'http://fixture', clientId: 'fixture', session: 'fixture' },
    Array.from({ length: 5 }, () => ({ mimeType: 'image/png', data: png })), '', 3000,
    async (_url, options) => {
      calls++;
      assert.equal(options.signal.aborted, false);
      return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
    }, { signal: abort.signal });
  abort.abort();
  assert.equal((await pending).ok, false);
  assert.equal(calls, 1);
});
