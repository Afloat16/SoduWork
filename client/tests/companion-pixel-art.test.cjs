'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { inflateSync } = require('node:zlib');
const { assets, frame, frames, rows } = require('../scripts/companion-pixel/render.cjs');
const people = require('../scripts/companion-pixel/people.cjs');
const friends = require('../scripts/companion-pixel/friends.cjs');
const characters = { ...people, ...friends };

// raster.cjs emits unfiltered RGBA scanlines. Compare pixels across zlib versions.
function checkPng(name, { width, height, data }) {
  const png = readFileSync(join(__dirname, '../assets/pet-skins/companions', name));
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), width);
  assert.equal(png.readUInt32BE(20), height);
  assert.deepEqual([...png.subarray(24, 29)], [8, 6, 0, 0, 0]);
  const chunks = [];
  for (let i = 8; i < png.length;) {
    const end = i + 8 + png.readUInt32BE(i);
    if (png.toString('ascii', i + 4, i + 8) === 'IDAT') chunks.push(png.subarray(i + 8, end));
    i = end + 4;
  }
  const pixels = inflateSync(Buffer.concat(chunks));
  const stride = width * 4;
  assert.equal(pixels.length, height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const offset = y * (stride + 1);
    assert.equal(pixels[offset], 0);
    assert.ok(pixels.subarray(offset + 1, offset + 1 + stride).equals(data.subarray(y * stride, (y + 1) * stride)),
      `${name} differs from its source at line ${y}`);
  }
}

for (const id of ['pixel-courier', 'pixel-coder', 'pixel-bot', 'pixel-fox']) {
  const draw = characters[id];
  test(`${id} preview, pose strip and atlas match the artwork`, () => {
    const generated = assets(draw);
    for (const suffix of ['.png', '-poses.png', '-atlas.png']) checkPng(id + suffix, generated[suffix]);
  });

  test(`${id} has opaque, animated and distinct actions and gaze directions`, () => {
    const loops = rows.map((pose, row) => {
      const body = [];
      for (let f = 0; f < frames; f++) {
        frame((p, state) => {
          p.data.fill(0); // Exclude the floor shadow and capture before renderer effects.
          draw(p, state);
          const alpha = new Set();
          for (let i = 3; i < p.data.length; i += 4) alpha.add(p.data[i]);
          assert.deepEqual(alpha, new Set([0, 255]), `invalid opacity for ${pose} frame ${f}`);
          body.push(p.data.toString('latin1'));
        }, row, f);
      }
      assert.ok(new Set(body).size > 1, `static ${pose} row ${row}`);
      return body.join('');
    });
    assert.equal(new Set(loops).size, rows.length);
  });
}
