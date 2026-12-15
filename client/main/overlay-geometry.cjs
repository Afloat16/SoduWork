'use strict';

function union(rects) {
  const x = Math.min(...rects.map(r => r.x)), y = Math.min(...rects.map(r => r.y));
  return { x, y, width: Math.max(...rects.map(r => r.x + r.width)) - x,
    height: Math.max(...rects.map(r => r.y + r.height)) - y };
}

// A spanning HWND has one scale. Combining per-monitor DIP rectangles first
// leaves gaps or overshoots on Windows when the monitors have different scales.
function desktop(screen, platform = process.platform) {
  const all = screen.getAllDisplays?.();
  const displays = all?.length ? all : [screen.getPrimaryDisplay()];
  if (platform !== 'win32' || !screen.dipToScreenRect) return { bounds: union(displays.map(d => d.bounds)) };
  const monitors = displays.map(d => ({ display: d, pixels: screen.dipToScreenRect(null, d.bounds) }));
  const pixels = union(monitors.map(m => m.pixels));
  const anchor = monitors.reduce((a, b) => a.pixels.width * a.pixels.height >= b.pixels.width * b.pixels.height ? a : b);
  const scale = anchor.display.scaleFactor || 1;
  return { pixels, bounds: {
    x: Math.round(anchor.display.bounds.x + (pixels.x - anchor.pixels.x) / scale),
    y: Math.round(anchor.display.bounds.y + (pixels.y - anchor.pixels.y) / scale),
    width: Math.ceil(pixels.width / scale), height: Math.ceil(pixels.height / scale),
  } };
}

// Desktop widgets share one host on the primary monitor on every platform.
// Keep the Windows physical rectangle for comparing mixed-DPI native bounds.
function primaryDesktop(screen, platform = process.platform) {
  const bounds = { ...screen.getPrimaryDisplay().bounds };
  return platform === 'win32' && screen.dipToScreenRect
    ? { bounds, pixels: screen.dipToScreenRect(null, bounds) } : { bounds };
}

function localPoint(screen, win, point, platform = process.platform) {
  const bounds = win.getContentBounds();
  if (platform !== 'win32' || !screen.dipToScreenPoint || !screen.dipToScreenRect) {
    return { x: point.x - bounds.x, y: point.y - bounds.y };
  }
  const pixels = screen.dipToScreenRect(win, bounds), cursor = screen.dipToScreenPoint(point);
  return { x: (cursor.x - pixels.x) * bounds.width / pixels.width,
    y: (cursor.y - pixels.y) * bounds.height / pixels.height };
}

function localDisplays(screen, win, platform = process.platform) {
  const all = screen.getAllDisplays?.();
  const primary = screen.getPrimaryDisplay?.();
  const displays = all?.length ? all : primary ? [primary] : [];
  let primaryIndex = primary ? displays.findIndex(d => d === primary ||
    (d.id != null && primary.id != null && String(d.id) === String(primary.id))) : -1;
  if (primaryIndex < 0 && primary) primaryIndex = displays.findIndex(d =>
    ['x', 'y', 'width', 'height'].every(key => d.bounds[key] === primary.bounds[key]));
  if (primaryIndex < 0) primaryIndex = displays.findIndex(d => d.bounds.x <= 0 && d.bounds.y <= 0 &&
    d.bounds.x + d.bounds.width > 0 && d.bounds.y + d.bounds.height > 0);
  if (primaryIndex < 0) primaryIndex = 0;
  const bounds = win.getContentBounds();
  const physical = platform === 'win32' && screen.dipToScreenRect;
  const windowPixels = physical ? screen.dipToScreenRect(win, bounds) : bounds;
  const sx = physical ? bounds.width / windowPixels.width : 1;
  const sy = physical ? bounds.height / windowPixels.height : 1;
  const local = rect => {
    const pixels = physical ? screen.dipToScreenRect(null, rect) : rect;
    return { x: (pixels.x - windowPixels.x) * sx, y: (pixels.y - windowPixels.y) * sy,
      width: pixels.width * sx, height: pixels.height * sy };
  };
  return displays.map((d, index) => {
    const workArea = d.workArea && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(d.workArea[key])) &&
      d.workArea.width > 0 && d.workArea.height > 0 ? d.workArea : d.bounds;
    return { ...local(d.bounds), id: d.id ?? null, primary: index === primaryIndex,
      workArea: local(workArea), scaleX: sx, scaleY: sy };
  });
}

module.exports = { desktop, primaryDesktop, localPoint, localDisplays };
