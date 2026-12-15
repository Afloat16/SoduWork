'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validate } = require('../main/pi-session/local-image-validation.cjs');
const localImages = require('../main/pi-session/local-image-turn.cjs');

const fixtures = {
  png: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR42mNkYPjPwMDAxMDAwMDAAAALHwEDmlnfSQAAAABJRU5ErkJggg==',
  jpeg: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCYALMOf//Z',
  webp: 'UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoCAAIAAkA4JaACdLoAA5gA/vkd2/+JC/+JC/+JC/8ZU9fAFPEgAA==',
};

test('a generated image needs complete, decodable pixels within the preview budget', async () => {
  const signal = new AbortController().signal;
  for (const [format, data] of Object.entries(fixtures)) {
    const bytes = Buffer.from(data, 'base64');
    assert.equal(await validate(bytes, signal), 'image/' + format);
    await assert.rejects(validate(bytes.subarray(0, 8), signal));
    await assert.rejects(validate(bytes.subarray(0, -2), signal));
  }
  const png = Buffer.from(fixtures.png, 'base64');
  const noPixels = Buffer.concat([png.subarray(0, 33), png.subarray(-12)]);
  await assert.rejects(validate(noPixels, signal));
  const oversized = Buffer.from(png);
  oversized.writeUInt32BE(32_000_001, 16);
  await assert.rejects(validate(oversized, signal));
  await assert.rejects(validate(png, AbortSignal.abort()), { name: 'AbortError' });
});

test('drawing verification accepts both UTF-16 SVG byte orders without relaxing XML checks', async () => {
  const signal = new AbortController().signal;
  const source = '<?xml version="1.0" encoding="UTF-16"?><svg xmlns="http://www.w3.org/2000/svg"><text>小鸟🐦</text></svg>';
  const check = bytes => validate(bytes, signal, 'image/svg+xml');
  for (const bigEndian of [false, true]) {
    const encoded = xml => {
      const bytes = Buffer.from('\uFEFF' + xml, 'utf16le');
      return bigEndian ? bytes.swap16() : bytes;
    };
    const bytes = encoded(source);
    assert.equal(await check(bytes), 'image/svg+xml');
    assert.deepEqual(bytes, encoded(source));
    await assert.rejects(check(bytes.subarray(0, -1)));
    await assert.rejects(check(encoded(source.replace('</text>', ''))));
    await assert.rejects(check(encoded(source.replace('<svg ', '<!DOCTYPE svg [<!ENTITY x "test">]><svg '))));
  }
});

test('drawing verification checks the declared format, GIF pixels and standalone SVG structure', async () => {
  const signal = new AbortController().signal;
  const svg = content => Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">' + content + '</svg>');
  const check = bytes => validate(bytes, signal, 'image/svg+xml');
  assert.equal(await check(svg('<circle r="4"/>')), 'image/svg+xml');
  await assert.rejects(check(svg('')));
  await assert.rejects(check(svg('<path>')));
  await assert.rejects(check(svg('<image href="https://example.invalid/reference.png"/>')));
  await assert.rejects(check(Buffer.from('<html><svg/></html>')));
  await assert.rejects(validate(Buffer.from(fixtures.png, 'base64'), signal, 'image/jpeg'));
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  assert.equal(await validate(gif, signal, 'image/gif'), 'image/gif');
  await assert.rejects(validate(gif.subarray(0, -1), signal, 'image/gif'));
});

test('replaying a local image receipt rechecks the saved pixels without billing again', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'image-receipt-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  t.mock.method(require('../main/pi-session/image-model'), 'resolveLocal', async () => ({
    baseUrl: 'http://provider.invalid', name: 'fixture',
  }));
  let calls = 0;
  const options = { handle: { cwd }, selected: {}, signal: new AbortController().signal, text: 'A boat',
    reuse: true, fileId: 'fixture', fetchImpl: async () => {
      calls++;
      return Response.json({ data: [{ b64_json: fixtures.png }] });
    } };
  const saved = await localImages.generateFile(options);
  assert.equal((await localImages.generateFile(options)).changedInTurn, false);
  fs.writeFileSync(saved.path, Buffer.from(fixtures.png, 'base64').subarray(0, 8));
  await assert.rejects(localImages.generateFile(options));
  assert.equal(calls, 1);
});
