'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTrayIcon } = require('../main/tray-icon.cjs');

function trayFixture() {
  const pixels = Buffer.alloc(64 * 64 * 4);
  for (let y = 12; y < 52; y++) {
    for (let x = 12; x < 52; x++) pixels[(64 * y + x) * 4 + 3] = 255;
  }
  const source = {
    isEmpty: () => false,
    getSize: () => ({ width: 64, height: 64 }),
    toBitmap: () => pixels,
    crop(bounds) {
      assert.deepEqual(bounds, { x: 11, y: 11, width: 42, height: 42 });
      return {
        resize({ width, height, quality }) {
          assert.equal(width, height);
          assert.equal(quality, 'best');
          return {
            width,
            representations: [],
            toPNG: () => Buffer.from(`png-${width}`),
            addRepresentation(rep) { this.representations.push(rep); },
          };
        },
      };
    },
  };
  return { createFromPath: () => source };
}

test('macOS menu bar uses a 16pt icon with a 32px Retina representation from the same crop', () => {
  const icon = createTrayIcon(trayFixture(), 'icon.png', 'darwin');
  assert.equal(icon.width, 16);
  assert.deepEqual(icon.representations, [{ scaleFactor: 2, buffer: Buffer.from('png-32') }]);
});

for (const platform of ['win32', 'linux']) {
  test(`${platform} keeps the 32px tray icon`, () => {
    const icon = createTrayIcon(trayFixture(), 'icon.png', platform);
    assert.equal(icon.width, 32);
    assert.deepEqual(icon.representations, []);
  });
}

test('missing tray artwork skips resizing and Retina encoding', () => {
  const empty = { isEmpty: () => true };
  assert.equal(createTrayIcon({ createFromPath: () => empty }, 'missing.png', 'darwin'), empty);
});
