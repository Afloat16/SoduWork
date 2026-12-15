'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { desktop, primaryDesktop, localPoint, localDisplays } = require('../main/overlay-geometry.cjs');

function mixedDpiFixture() {
  const displays = [
    { id: 10, bounds: { x: 0, y: 0, width: 2048, height: 1280 },
      workArea: { x: 0, y: 0, width: 2008, height: 1280 }, scaleFactor: 1.25 },
    { id: 20, bounds: { x: -2560, y: -200, width: 2560, height: 1440 },
      workArea: { x: -2560, y: -200, width: 2560, height: 1400 }, scaleFactor: 1.5 },
  ];
  const origins = new Map([[10, { x: 0, y: 0 }], [20, { x: -3840, y: -300 }]]);
  const monitorAt = p => displays.find(d => p.x >= d.bounds.x && p.x < d.bounds.x + d.bounds.width &&
    p.y >= d.bounds.y && p.y < d.bounds.y + d.bounds.height);
  const calls = [];
  const screen = { getAllDisplays: () => displays, getPrimaryDisplay: () => ({ ...displays[0] }),
    dipToScreenRect(window, rect) {
      calls.push({ window, rect: { ...rect } });
      if (window) return { x: Math.round(rect.x * 1.25), y: Math.round(rect.y * 1.25),
        width: Math.round(rect.width * 1.25), height: Math.round(rect.height * 1.25) };
      const d = monitorAt({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
      assert.ok(d, 'the source rectangle belongs to a real monitor');
      const origin = origins.get(d.id), scale = d.scaleFactor;
      return { x: Math.round(origin.x + (rect.x - d.bounds.x) * scale),
        y: Math.round(origin.y + (rect.y - d.bounds.y) * scale),
        width: Math.round(rect.width * scale), height: Math.round(rect.height * scale) };
    },
    dipToScreenPoint(point) {
      const d = monitorAt(point), origin = origins.get(d.id);
      return { x: origin.x + (point.x - d.bounds.x) * d.scaleFactor,
        y: origin.y + (point.y - d.bounds.y) * d.scaleFactor };
    },
  };
  return { screen, displays, calls };
}

test('equal-scale desktop bounds include negative-origin portrait monitors', () => {
  const screens = [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { bounds: { x: -1080, y: -500, width: 1080, height: 1920 } }];
  assert.deepEqual(desktop({ getAllDisplays: () => screens }, 'linux').bounds,
    { x: -1080, y: -500, width: 3000, height: 1920 });
});

test('mixed Windows scales use physical monitor coverage and the spanning window scale', () => {
  const { screen } = mixedDpiFixture();
  assert.deepEqual(desktop(screen, 'win32'), {
    pixels: { x: -3840, y: -300, width: 6400, height: 2160 },
    bounds: { x: -2560, y: -200, width: 4267, height: 1440 },
  });
});

test('desktop widget hosts use only the selected primary monitor on every platform', () => {
  const { screen, displays } = mixedDpiFixture();
  for (const platform of ['win32', 'linux', 'darwin']) {
    const result = primaryDesktop(screen, platform);
    assert.deepEqual(result.bounds, displays[0].bounds, platform);
    if (platform === 'win32') assert.deepEqual(result.pixels, { x: 0, y: 0, width: 2560, height: 1600 });
    else assert.equal(result.pixels, undefined);
    result.bounds.width = 1;
    assert.equal(displays[0].bounds.width, 2048, 'host geometry must not mutate native display metadata');
    const changed = { ...screen, getPrimaryDisplay: () => displays[1] };
    assert.deepEqual(primaryDesktop(changed, platform).bounds, displays[1].bounds, platform);
  }
});

test('mixed-DPI primary hosts expose local work areas and cursor points in one coordinate space', () => {
  const { screen, displays } = mixedDpiFixture();
  const host = primaryDesktop(screen, 'win32');
  const win = { getContentBounds: () => host.bounds };
  const primary = localDisplays(screen, win, 'win32').find(d => d.primary);
  assert.deepEqual(primary.workArea, { x: 0, y: 0, width: 2008, height: 1280 });
  assert.deepEqual(localPoint(screen, win, { x: 200, y: 100 }, 'win32'), { x: 200, y: 100 });
  assert.equal(primary.width, displays[0].bounds.width);
});

test('cursor hit testing crosses DPI boundaries in physical space before converting to local DIP', () => {
  const win = { getContentBounds: () => ({ x: -3072, y: -240, width: 5120, height: 1728 }) };
  const { screen } = mixedDpiFixture();
  assert.deepEqual(localPoint(screen, win, { x: -2000, y: 0 }, 'win32'), { x: 672, y: 240 });
  assert.deepEqual(localPoint(screen, win, { x: 200, y: 0 }, 'win32'), { x: 3272, y: 240 });
});

test('macOS work areas retain menu-bar and Dock insets in the overlay coordinate system', () => {
  const displays = [
    { id: 'primary', bounds: { x: 0, y: 0, width: 1512, height: 982 },
      workArea: { x: 0, y: 38, width: 1512, height: 862 } },
    { id: 'left', bounds: { x: -1200, y: -300, width: 1200, height: 1600 },
      workArea: { x: -1140, y: -276, width: 1140, height: 1576 } },
  ];
  const win = { getContentBounds: () => ({ x: -1200, y: -300, width: 2712, height: 1600 }) };
  const result = localDisplays({ getAllDisplays: () => displays, getPrimaryDisplay: () => displays[0] }, win, 'darwin');
  assert.deepEqual(result, [
    { id: 'primary', primary: true, x: 1200, y: 300, width: 1512, height: 982,
      workArea: { x: 1200, y: 338, width: 1512, height: 862 }, scaleX: 1, scaleY: 1 },
    { id: 'left', primary: false, x: 0, y: 0, width: 1200, height: 1600,
      workArea: { x: 60, y: 24, width: 1140, height: 1576 }, scaleX: 1, scaleY: 1 },
  ]);
});

test('Windows work-area rectangles undergo their own physical conversion before overlay scaling', () => {
  const { screen, displays, calls } = mixedDpiFixture();
  const win = { getContentBounds: () => ({ x: -3072, y: -240, width: 5120, height: 1728 }) };
  const result = localDisplays(screen, win, 'win32');
  assert.deepEqual(result, [
    { id: 10, primary: true, x: 3072, y: 240, width: 2048, height: 1280,
      workArea: { x: 3072, y: 240, width: 2008, height: 1280 }, scaleX: 0.8, scaleY: 0.8 },
    { id: 20, primary: false, x: 0, y: 0, width: 3072, height: 1728,
      workArea: { x: 0, y: 0, width: 3072, height: 1680 }, scaleX: 0.8, scaleY: 0.8 },
  ]);
  assert.ok(calls.some(call => call.window === null && call.rect.width === displays[0].workArea.width));
  assert.ok(calls.some(call => call.window === null && call.rect.height === displays[1].workArea.height));
});

test('missing primary-display API uses the origin monitor rather than the last monitor', () => {
  const displays = [
    { id: 'left', bounds: { x: -800, y: 0, width: 800, height: 600 } },
    { id: 'primary', bounds: { x: 0, y: 0, width: 1000, height: 700 } },
    { id: 'right', bounds: { x: 1000, y: 0, width: 800, height: 600 } },
  ];
  const result = localDisplays({ getAllDisplays: () => displays },
    { getContentBounds: () => ({ x: -800, y: 0, width: 2600, height: 700 }) }, 'linux');
  assert.deepEqual(result.map(d => d.primary), [false, true, false]);
  assert.deepEqual(result[1].workArea, { x: 800, y: 0, width: 1000, height: 700 });
});

test('primary display identity wins when mirrored monitors share bounds', () => {
  const bounds = { x: 0, y: 0, width: 1000, height: 700 };
  const displays = [{ id: 1, bounds }, { id: 2, bounds }];
  const result = localDisplays({ getAllDisplays: () => displays, getPrimaryDisplay: () => ({ id: 2, bounds }) },
    { getContentBounds: () => bounds }, 'darwin');
  assert.deepEqual(result.map(d => d.primary), [false, true]);
});
