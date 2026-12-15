'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');

function fixture(displays, host, initialQuery = false) {
  const events = [];
  const context = { window: { innerWidth: 1800, innerHeight: 1000, soduWorkAPI: host,
    dispatchEvent: event => events.push(event.type) },
    CustomEvent: class { constructor(type) { this.type = type; } } };
  const source = fs.readFileSync(path.join(__dirname, '../core/electron.js'), 'utf8');
  vm.createContext(context);
  const end = initialQuery ? source.indexOf('let overlayDepth=0;')
    : source.indexOf("if(HAS_NATIVE_SHAPE&&typeof window.soduWorkAPI.getOverlayShape");
  vm.runInContext(source.slice(0, end), context);
  if (displays) context.rememberOverlayDisplays({ displays });
  return { context, events, plain: value => JSON.parse(JSON.stringify(value)) };
}

const display = (id, x, y, width, height, extra = {}) => ({ id, x, y, width, height,
  workArea: { x, y: y + 30, width, height: height - 90 }, ...extra });

test('viewport fallback is usable while display metadata remains distinguishably unavailable', () => {
  const f = fixture(), c = f.context;
  assert.equal(c.hasOverlayDisplayInfo(), false);
  assert.equal(c.getOverlayDisplayById('missing'), null);
  assert.deepEqual(f.plain(c.getOverlayWorkArea(0, 0, 72, 72, true)),
    { x: 0, y: 0, width: 1800, height: 1000 });
  assert.equal(c.getOverlayDisplay(0, 0, 72, 72, true).id, null);
  c.rememberOverlayDisplays({ displays: [display('primary', 300, 0, 1500, 1000, { primary: true })] });
  assert.equal(c.hasOverlayDisplayInfo(), true);
  assert.equal(c.getOverlayDisplay(0, 0, 72, 72, true).id, 'primary');
  assert.deepEqual(f.events, ['overlay-displays-changed']);
});

test('primary selection ignores enumeration order and preserves scale metadata for restoration', () => {
  const f = fixture([
    display('left', 0, 0, 1000, 800),
    display(0, 1000, 200, 1800, 1000, { primary: true, scaleX: 0.8, scaleY: 0.8 }),
    display('right', 2800, 0, 1200, 900),
  ]);
  const selected = f.context.getOverlayDisplay(2900, 100, 72, 72, true);
  assert.equal(selected.id, 0);
  assert.equal(selected.scaleX, 0.8); assert.equal(selected.scaleY, 0.8);
  assert.deepEqual(f.plain(f.context.getOverlayWorkArea(2900, 100, 72, 72, true)),
    { x: 1000, y: 230, width: 1800, height: 910 });
  assert.equal(f.context.getOverlayDisplayById('0').id, 0);
});

test('rectangles straddling displays choose the largest overlap rather than their top-left screen', () => {
  const f = fixture([display('left', 0, 0, 1000, 800, { primary: true }), display('right', 1000, 0, 1000, 800)]);
  assert.equal(f.context.getOverlayDisplay(950, 400, 200, 100).id, 'right');
  assert.deepEqual(f.plain(f.context.getOverlayWorkArea(950, 400, 200, 100)),
    { x: 1000, y: 30, width: 1000, height: 710 });
});

test('negative coordinates and monitor gaps select the nearest real monitor', () => {
  const f = fixture([
    display('left', -1000, -200, 1000, 800),
    display('primary', 0, 0, 1200, 900, { primary: true }),
    display('right', 1200, 100, 800, 600),
  ]);
  assert.equal(f.context.getOverlayDisplay(-800, -120, 72, 72).id, 'left');
  assert.equal(f.context.getOverlayDisplay(-1500, 0, 72, 72).id, 'left');
  assert.equal(f.context.getOverlayDisplay(1210, 0, 72, 72).id, 'primary');
});

test('equal overlap and distance use the primary monitor as a stable tie breaker', () => {
  const f = fixture([display('right', 1000, 0, 1000, 800),
    display('primary', 0, 0, 1000, 800, { primary: true })]);
  assert.equal(f.context.getOverlayDisplay(950, 400, 100, 100).id, 'primary');
});

test('work-area validation clips valid insets to bounds and rejects invalid metadata', () => {
  const f = fixture([
    display('clipped', 0, 0, 1000, 800, { primary: true,
      workArea: { x: -20, y: 25, width: 980, height: 1000 } }),
    display('invalid-area', 1000, 0, 1000, 800, { workArea: { x: 1000, y: 0, width: NaN, height: 700 },
      scaleX: Infinity, scaleY: -1 }),
    display({ invalid: 'id' }, 2000, 0, 1000, 800, { workArea: { x: 6000, y: 0, width: 100, height: 100 } }),
    display('invalid-bounds', 0, 0, -100, 500),
  ]);
  assert.deepEqual(f.plain(f.context.getOverlayDisplayById('clipped').workArea),
    { x: 0, y: 25, width: 960, height: 775 });
  const invalid = f.context.getOverlayDisplayById('invalid-area');
  assert.deepEqual(f.plain(invalid.workArea), { x: 1000, y: 0, width: 1000, height: 800 });
  assert.equal(invalid.scaleX, 1); assert.equal(invalid.scaleY, 1);
  assert.equal(f.context.getOverlayDisplayById('invalid-bounds'), null);
  assert.equal(f.context.getOverlayDisplay(2100, 100, 72, 72).id, null);
  assert.deepEqual(f.plain(f.context.getOverlayWorkArea(2100, 100, 72, 72)),
    { x: 2000, y: 0, width: 1000, height: 800 });
});

test('selection returns copies so a caller cannot alter cached display bounds or work areas', () => {
  const original = display('primary', 0, 0, 1200, 900, { primary: true });
  const f = fixture([original]);
  original.workArea.y = 500;
  const selected = f.context.getOverlayDisplayById('primary');
  selected.x = 600; selected.workArea.y = 700;
  const next = f.context.getOverlayDisplay(0, 0, 72, 72);
  assert.equal(next.x, 0); assert.equal(next.workArea.y, 30);
  assert.equal(f.context.getOverlayDisplayById(null), null);
});

test('dock-compatible position clamping retains whole-display bounds rather than work-area insets', () => {
  const f = fixture([display('primary', 0, 0, 1000, 800, { primary: true,
    workArea: { x: 60, y: 25, width: 940, height: 675 } })]);
  assert.deepEqual(f.plain(f.context.clampOverlayPosition(10, 730, 60, 60)), { x: 10, y: 730 });
  assert.deepEqual(f.plain(f.context.getOverlayWorkArea(10, 730, 60, 60)),
    { x: 60, y: 25, width: 940, height: 675 });
});

test('paint-only display selection intersects work areas with the actual viewport without changing metadata', () => {
  const f = fixture([
    display('primary', 1920, 0, 1512, 982, { primary: true, workArea: { x: 1920, y: 38, width: 1512, height: 862 } }),
    display('left', 0, 0, 1920, 1080, { workArea: { x: 0, y: 24, width: 1920, height: 1016 } }),
  ]);
  f.context.window.innerWidth = 1512; f.context.window.innerHeight = 982;
  const visible = f.context.getOverlayVisibleDisplay(3336, 804, 72, 72, true);
  assert.equal(visible.id, 'left', 'a physically primary display outside the surface cannot consume painting');
  assert.deepEqual(f.plain(visible.workArea), { x: 0, y: 24, width: 1512, height: 958 });
  assert.equal(f.context.getOverlayDisplay(0, 0, 72, 72, true).id, 'primary');
  assert.deepEqual(f.plain(f.context.getOverlayDisplayById('primary').workArea),
    { x: 1920, y: 38, width: 1512, height: 862 });
});

test('partially covered work areas are eligible only when the requested pet can fit', () => {
  const f = fixture([display('primary', 0, 0, 800, 600, { primary: true }),
    display('secondary', 1000, 300, 800, 600)]);
  f.context.window.innerWidth = 1080; f.context.window.innerHeight = 600;
  assert.equal(f.context.getOverlayVisibleDisplay(1600, 400, 72, 72).id, 'secondary');
  assert.deepEqual(f.plain(f.context.getOverlayVisibleDisplay(1600, 400, 72, 72).workArea),
    { x: 1000, y: 330, width: 80, height: 270 });
  assert.equal(f.context.getOverlayVisibleDisplay(1600, 400, 100, 100).id, 'primary');
  assert.equal(f.context.getOverlayVisibleDisplay(1600, 400, 10000, 10000), null);
  f.context.window.innerWidth = NaN;
  assert.equal(f.context.getOverlayVisibleDisplay(1600, 400, 72, 72), null);
});

test('paint-only viewport fallback before metadata does not imply native display readiness', () => {
  const f = fixture();
  assert.deepEqual(f.plain(f.context.getOverlayVisibleDisplay(9999, 9999, 72, 72).workArea),
    { x: 0, y: 0, width: 1800, height: 1000 });
  assert.equal(f.context.hasOverlayDisplayInfo(), false);
});

test('removing all displays clears readiness instead of retaining stale topology', () => {
  const f = fixture([display('old', 0, 0, 1000, 800)]);
  f.context.rememberOverlayDisplays({ displays: [] });
  assert.equal(f.context.hasOverlayDisplayInfo(), false);
  assert.equal(f.context.getOverlayDisplayById('old'), null);
  assert.deepEqual(f.plain(f.context.getOverlayWorkArea(0, 0, 72, 72)),
    { x: 0, y: 0, width: 1800, height: 1000 });
});

test('native work-area events supersede older initial or resize snapshots', () => {
  let notify;
  const f = fixture(undefined, { onOverlayDisplaysChanged: callback => { notify = callback; } });
  const old = display('primary', 0, 0, 1200, 900, { primary: true });
  const next = { ...old, workArea: { x: 80, y: 30, width: 1120, height: 870 } };
  assert.equal(typeof notify, 'function');
  notify({ displays: [next], displayRevision: 4 });
  f.context.rememberOverlayDisplays({ displays: [old], displayRevision: 3 });
  assert.deepEqual(f.plain(f.context.getOverlayWorkArea(0, 0, 72, 72)), next.workArea);
  assert.equal(f.events.length, 1, 'the old query does not dispatch a topology change');
  const latest = { ...next, workArea: { x: 0, y: 30, width: 1200, height: 800 } };
  notify({ displays: [latest], displayRevision: 5 });
  assert.deepEqual(f.plain(f.context.getOverlayWorkArea(0, 0, 72, 72)), latest.workArea);
  assert.equal(f.events.length, 2);
});

test('legacy unversioned hosts work until versioned metadata establishes ordering', () => {
  const f = fixture([display('legacy', 0, 0, 1200, 900)]);
  assert.equal(f.context.getOverlayDisplay(0, 0, 72, 72).id, 'legacy');
  f.context.rememberOverlayDisplays({ displays: [display('new', 0, 0, 1200, 900)], displayRevision: 0 });
  f.context.rememberOverlayDisplays({ displays: [display('old-unversioned', 0, 0, 1200, 900)] });
  assert.equal(f.context.getOverlayDisplay(0, 0, 72, 72).id, 'new');
  for (const displayRevision of [-1, NaN, Infinity, 1.5, '2']) {
    f.context.rememberOverlayDisplays({ displays: [display('invalid-revision', 0, 0, 1200, 900)], displayRevision });
  }
  assert.equal(f.context.getOverlayDisplay(0, 0, 72, 72).id, 'new');
});

test('a native push received during the initial invoke cannot be undone by its late Promise result', async () => {
  let notify, resolveInitial;
  const f = fixture(undefined, { setOverlayShape() {},
    onOverlayDisplaysChanged: callback => { notify = callback; },
    getOverlayShape: () => new Promise(resolve => { resolveInitial = resolve; }) }, true);
  notify({ displays: [display('current', 0, 0, 1200, 900)], displayRevision: 8 });
  resolveInitial({ displays: [display('outdated', 0, 0, 1200, 900)], displayRevision: 7, supported: false });
  await Promise.resolve();
  assert.equal(f.context.getOverlayDisplay(0, 0, 72, 72, true).id, 'current');
  assert.deepEqual(f.events, ['overlay-displays-changed']);
});
