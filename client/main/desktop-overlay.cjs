'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const _overlayShape = require('./overlay-shape');
const _overlayGeometry = require('./overlay-geometry.cjs');

// Electron's setShape clips painting as well as clicks. Xwayland can present
// the entire pixmap, including unpainted pixels outside that clip. On an ARGB
// desktop change only ShapeInput. One isolated worker owns one fixed XID.
const X11_INPUT = String.raw`
import ctypes as c, json, os, select, struct, sys
X = c.CDLL('libX11.so.6')
S = c.CDLL('libXext.so.6')
X.XOpenDisplay.restype = c.c_void_p
d = c.c_void_p(X.XOpenDisplay(None))
if not d:
    sys.exit(1)
w = c.c_ulong(int(sys.argv[1]))
screen = X.XDefaultScreen(d)
sel = X.XInternAtom(d, ('_NET_WM_CM_S%d' % screen).encode(), 1)
major, minor = c.c_int(), c.c_int()
if not sel or not X.XGetSelectionOwner(d, sel) or not S.XShapeQueryVersion(d, c.byref(major), c.byref(minor)) or (major.value, minor.value) < (1, 1):
    sys.exit(1)
root, depth, tmp = c.c_ulong(), c.c_int(), c.c_int()
if not X.XGetGeometry(d, w, c.byref(root), *([c.byref(tmp)]*5), c.byref(depth)) or depth.value != 32:
    sys.exit(1)
# Reject stale handles before touching the window.
pid_atom = X.XInternAtom(d, b'_NET_WM_PID', 1)
kind, fmt, length, extra, data = c.c_ulong(), c.c_int(), c.c_ulong(), c.c_ulong(), c.c_void_p()
if not pid_atom or X.XGetWindowProperty(d, w, pid_atom, 0, 1, 0, 6, c.byref(kind),
                                        c.byref(fmt), c.byref(length), c.byref(extra), c.byref(data)):
    sys.exit(1)
if not data or fmt.value != 32 or length.value != 1 or c.c_ulong.from_address(data.value).value != os.getppid():
    sys.exit(1)
X.XFree(data)

F = c.CDLL('libXfixes.so.3')
if not F.XFixesQueryVersion(d, c.byref(major), c.byref(minor)) or major.value < 2:
    sys.exit(1)
fd = X.XConnectionNumber(d)
S.XShapeSelectInput(d, w, 1)
X.XSelectInput(d, w, 1 << 17)  # StructureNotifyMask

# Resizing a cropped surface changes its origin. The old top-left pixels
# must not be copied into the new coordinate system before the next paint.
class Attributes(c.Structure):
    _fields_ = [('background_pixmap', c.c_ulong), ('background_pixel', c.c_ulong),
                ('border_pixmap', c.c_ulong), ('border_pixel', c.c_ulong),
                ('bit_gravity', c.c_int), ('win_gravity', c.c_int), ('backing_store', c.c_int),
                ('backing_planes', c.c_ulong), ('backing_pixel', c.c_ulong),
                ('save_under', c.c_int), ('events', c.c_long), ('propagate', c.c_long),
                ('override_redirect', c.c_int), ('colormap', c.c_ulong), ('cursor', c.c_ulong)]

X.XChangeWindowAttributes(d, w, (1 << 1) | (1 << 4), c.byref(Attributes()))
region = F.XFixesCreateRegion(d, None, 0)

# KWin may promote a frequently changing translucent surface to a hardware
# plane. Keep it composited by overlapping it with a stationary, transparent
# input-empty surface. Only map it with this toolbar, never a desktop layer.
def make_anchor():
    session = os.environ.get('XDG_SESSION_TYPE')
    if session != 'wayland' and (session or not os.environ.get('WAYLAND_DISPLAY')):
        return None
    if 'KDE' not in os.environ.get('XDG_CURRENT_DESKTOP', '').upper().split(':') and not os.environ.get('KDE_FULL_SESSION'):
        return None
    class VisualInfo(c.Structure):
        _fields_ = [('visual', c.c_void_p), ('id', c.c_ulong), ('screen', c.c_int),
                    ('depth', c.c_int), ('kind', c.c_int), ('red', c.c_ulong),
                    ('green', c.c_ulong), ('blue', c.c_ulong), ('size', c.c_int), ('bits', c.c_int)]
    v = VisualInfo()
    if not X.XMatchVisualInfo(d, screen, 32, 4, c.byref(v)):
        return None
    visual = c.c_void_p(v.visual)
    attrs = Attributes(override_redirect=1, colormap=X.XCreateColormap(d, root, visual, 0))
    mask = (1 << 1) | (1 << 3) | (1 << 9) | (1 << 13)
    xid = X.XCreateWindow(d, root, 0, 0, 2, 2, 0, 32, 1, visual, mask, c.byref(attrs))
    F.XFixesSetWindowShapeRegion(d, xid, 2, 0, 0, region)
    prop = X.XInternAtom(d, b'_SODUWORK_COMPOSITION_ANCHOR', 0)
    X.XChangeProperty(d, xid, prop, 33, 32, 0, c.byref(w), 1)
    return xid

DESTROY, UNMAP, MAP, CONFIGURE = 17, 18, 19, 22
anchor = make_anchor()

def follow_owner(event_type):
    if event_type == UNMAP:
        X.XUnmapWindow(d, anchor)
    else:
        x, y, child = c.c_int(), c.c_int(), c.c_ulong()
        if X.XTranslateCoordinates(d, w, root, 0, 0, c.byref(x), c.byref(y), c.byref(child)):
            X.XMoveWindow(d, anchor, x.value, y.value)
            if event_type == MAP:
                X.XMapRaised(d, anchor)
    X.XFlush(d)

S.XShapeGetRectangles.restype = F.XFixesFetchRegion.restype = c.c_void_p
count, ordering = c.c_int(), c.c_int()
def read(ptr):
    if not ptr:
        return b''
    try:
        return c.string_at(ptr, count.value * 8)
    finally:
        X.XFree(c.c_void_p(ptr))

def apply():
    F.XFixesSetWindowShapeRegion(d, w, 2, 0, 0, region)
    X.XFlush(d)

apply()
X.XSync(d, 0)
os.write(1, b'R')
event = (c.c_long * 24)()
pending = expected = b''
while True:
    ready, _, _ = select.select([0, fd], [], [], 0 if X.XPending(d) else None)
    changed = False
    while X.XPending(d):
        X.XNextEvent(d, event)
        kind = c.c_int.from_buffer(event).value
        if kind == DESTROY:
            sys.exit(0)
        if anchor and kind in (UNMAP, MAP, CONFIGURE):
            follow_owner(kind)
        # The only extension event selected on this connection is ShapeNotify.
        changed = changed or kind >= 64
    if 0 in ready:
        data = os.read(0, 65536)
        if not data:
            break
        pending += data
        if b'\n' in pending:
            line, pending = pending.rsplit(b'\n', 1)
            rects = json.loads(line.rsplit(b'\n', 1)[-1])
            raw = b''.join(struct.pack('=hhHH', *r) for r in rects)
            F.XFixesSetRegion(d, region, raw, len(rects))
            expected = read(F.XFixesFetchRegion(d, region, c.byref(count)))
            apply()
            X.XSync(d, 0)
            os.write(1, b'A')
            continue
    # Chromium refreshes frame hints on resize, resetting input to a tiny
    # parking rectangle. Compare canonical regions to ignore our own writes.
    if changed and read(S.XShapeGetRectangles(d, w, 2, c.byref(count), c.byref(ordering))) != expected:
        apply()
`;

// Owns only the desktop pet/dock overlay. Work windows remain independent.
function create({ app, BrowserWindow, WebContentsView, ipcMain, screen, globalShortcut, Notification,
  powerMonitor, getRendererRoot: rendererRoot, getIcon: _appIcon, translate: _nativeText,
  getWorkWindows = () => [], timers = globalThis, now = Date.now, platform = process.platform,
  spawn = require('node:child_process').spawn, env = process.env }) {
  const ozone = platform === 'linux' && app.commandLine?.getSwitchValue?.('ozone-platform');
  // Native Wayland provides neither global cursor coordinates nor setShape.
  // Use a bounded, opaque window there so input can never cover the desktop.
  const waylandPanel = ozone === 'wayland';
  const NATIVE_SHAPE = platform === 'win32' || (platform === 'linux' && !waylandPanel);
  const x11 = platform === 'linux' && (ozone === 'x11' ||
    ((!ozone || ozone === 'auto') && env.XDG_SESSION_TYPE === 'x11' && !!env.DISPLAY));
  const setTimeout = timers.setTimeout.bind(timers), clearTimeout = timers.clearTimeout.bind(timers);
  const setInterval = timers.setInterval.bind(timers), clearInterval = timers.clearInterval.bind(timers);
  let mainWindow = null;
  let viewport = null;

  function createInputRegion(win) {
    if (typeof win.getNativeWindowHandle !== 'function') return null;
    const python = app.isPackaged ? path.join(process.resourcesPath, 'python/bin/python3') : '/usr/bin/python3';
    const id = win.getNativeWindowHandle().readUInt32LE(0);
    // Chromium must default to passthrough even if it refreshes its frame hints.
    win.setIgnoreMouseEvents(true);
    let worker;
    try {
      worker = spawn(python, ['-I', '-S', '-u', '-c', X11_INPUT, String(id)], { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {
      return null;
    }
    let pending = true, closed = false, busy = false;
    let sent = '[]', wanted = sent, release = false;
    let lastTargets = null;
    let timeout = setTimeout(fallback, 2000);
    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      worker.kill();
    }
    function fallback() {
      if (closed) return;
      close();
      if (!isCurrent(win)) return;
      viewport.input = null;
      _overlayInputIgnored = null;
      // An exiting helper may have left an active hit mask on the server.
      // Reset Chromium's cached passthrough state while the window is hidden.
      if (!pending) {
        if (win.isVisible()) win.hide();
        win.setIgnoreMouseEvents(false);
        win.setIgnoreMouseEvents(true);
      }
      if (!applyOverlayShape(_lastOverlayRects, false, _lastVisualRects, _overlayPetPriorityRects)) {
        emergencyPassthrough('桌面组件的原生区域初始化失败');
        return;
      }
      syncOverlayVisibility();
    }
    // Coalesce updates, but never skip a release between identical targets.
    function flush() {
      if (closed || pending || busy || (!release && sent === wanted)) return;
      busy = true;
      sent = release ? '[]' : wanted;
      release = false;
      timeout = setTimeout(fallback, 1500);
      worker.stdin.write(sent + '\n');
    }
    _windowDisposers.push(close);
    worker.on('error', fallback);
    worker.stdin.on('error', fallback);
    worker.stdout.on('error', fallback);
    worker.once('exit', fallback);
    worker.stdout.on('data', chunk => {
      if (closed || !isCurrent(win)) return;
      if (chunk.toString() !== (pending ? 'R' : 'A')) return fallback();
      clearTimeout(timeout);
      if (pending) {
        pending = false;
        syncOverlayVisibility();
      } else {
        busy = false;
        flush();
      }
    });
    return {
      get pending() { return pending; },
      resetScale() { lastTargets = null; },
      set(rects) {
        if (closed || pending || rects === lastTargets) return;
        const scale = rects.length ? screen.getPrimaryDisplay().scaleFactor || 1 : 1;
        const pixels = rects.map(({x, y, width, height}) => [
          Math.floor(x * scale), Math.floor(y * scale),
          Math.ceil((x + width) * scale) - Math.floor(x * scale),
          Math.ceil((y + height) * scale) - Math.floor(y * scale)
        ]);
        wanted = JSON.stringify(pixels);
        lastTargets = rects;
        if (!rects.length && sent !== '[]') release = true;
        flush();
      }
    };
  }

  // A compositor can present the backing buffer independently of the X shape.
  // Bound the surface itself, keeping the view in desktop coordinates for
  // layout, saved anchors and pointer capture.
  function createViewport(win, desktop, webPreferences) {
    const View = WebContentsView || require('electron').WebContentsView;
    const view = new View({ webPreferences });
    view.setBackgroundColor('#00000000');
    win.contentView.addChildView(view);
    // Keep the existing window identity for broadcasts and trusted IPC. The
    // empty host never loads a page or gets a preload bridge.
    const contents = view.webContents;
    Object.defineProperty(win, 'webContents', { value: contents });
    win.once('closed', () => { if (!contents.isDestroyed()) contents.close(); });
    let crop;
    function update(rects, next = desktop) {
      const left = Math.min(...rects.map(r => r.x));
      const top = Math.min(...rects.map(r => r.y));
      const width = Math.max(...rects.map(r => r.x + r.width)) - left;
      const height = Math.max(...rects.map(r => r.y + r.height)) - top;
      const bounds = { x: next.x + left, y: next.y + top, width, height };
      if (!crop || !_overlayShape.equal([crop], [bounds]) || !_overlayShape.equal([desktop], [next])) {
        // A failed native resize must retry against the new desktop on recovery.
        crop = null;
        desktop = next;
        view.setBounds({ x: -left, y: -top, width: next.width, height: next.height });
        win.setBounds(bounds);
        crop = bounds;
      }
      return rects.map(r => ({ ...r, x: r.x - left, y: r.y - top }));
    }
    function targetsFor(rects) {
      return _overlayShape.normalize(rects.map(r => ({
        ...r, x: r.x + desktop.x - crop.x, y: r.y + desktop.y - crop.y
      })), crop);
    }
    return { update, targetsFor, targets: [], getContentBounds: () => desktop, input: createInputRegion(win) };
  }

  let _started = false;
  let _disposed = false;
  let quitting = false;
  let _navigationId = 0;
  const _pendingTimeouts = new Set();
  const _windowDisposers = [];
  const _lifecycleDisposers = [];
  const _ipcDisposers = [];

  function isCurrent(win) {
    return !_disposed && !!win && mainWindow === win && !win.isDestroyed();
  }
  function later(callback, delay, owner = mainWindow) {
    if (!isCurrent(owner)) return null;
    const timer = setTimeout(() => {
      _pendingTimeouts.delete(timer);
      if (isCurrent(owner)) callback();
    }, delay);
    _pendingTimeouts.add(timer);
    return timer;
  }
  function resetRendererHealth() {
    // Resume and the two-second heartbeat also refresh any missed display transition.
    _idleProjection = null;
    _lastHeartbeat = now();
    _heartbeatMisses = 0;
    _rendererUnresponsive = false;
    if (_unresponsiveTimer) { clearTimeout(_unresponsiveTimer); _unresponsiveTimer = null; }
  }
  function releaseWindowResources() {
    for (const dispose of _windowDisposers.splice(0)) dispose();
    for (const timer of _pendingTimeouts) clearTimeout(timer);
    _pendingTimeouts.clear();
    if (_heartbeatTimer) { clearInterval(_heartbeatTimer); _heartbeatTimer = null; }
    clearReadyWatchdog();
    if (_unresponsiveTimer) { clearTimeout(_unresponsiveTimer); _unresponsiveTimer = null; }
    _stopOverlayInputGuard();
  }
  function _stopOverlayInputGuard() {
    _idleProjection = null;
    if (_overlayInputGuardTimer) { clearInterval(_overlayInputGuardTimer); _overlayInputGuardTimer = null; }
  }
  function reload() {
    if (!isCurrent(mainWindow)) return;
    if (_emergencyMode) { recoverFromEmergency(); return; }
    _setOverlayInputIgnored(true);
    _rendererReady = false;
    syncOverlayVisibility();
    resetRendererHealth();
    mainWindow.reload();
    startHeartbeatWatchdog();
  }
  function start() {
    if (_started || _disposed) return;
    _started = true;
    if (waylandPanel) {
      const beforeQuit = () => { quitting = true; };
      app.once('before-quit', beforeQuit);
      _lifecycleDisposers.push(() => app.removeListener('before-quit', beforeQuit));
    }
    const focusChanged = (_event, win) => {
      if (!mainWindow) return;
      if (win === mainWindow) {
        setWorkWindowFocused(false);
        return;
      }
      setWorkWindowFocused(true);
      notifyOverlayBlur();
    };
    app.on('browser-window-focus', focusChanged);
    _lifecycleDisposers.push(() => app.removeListener('browser-window-focus', focusChanged));
    const blurChanged = (_event, win) => {
      /* Overlay blur is an intentional passthrough transition, not a work-window hand-off. */
      if (win && win === mainWindow) return;
      /*
       * A work window can lose focus to another application without a corresponding
       * browser-window-focus event. Refresh the desktop layer in that case; input
       * ownership remains guarded separately during an internal focus hand-off.
       */
      const focused = typeof BrowserWindow.getFocusedWindow === 'function'
        ? BrowserWindow.getFocusedWindow() : null;
      if (focused && focused !== mainWindow) return;
      setWorkWindowFocused(false);
    };
    app.on('browser-window-blur', blurChanged);
    _lifecycleDisposers.push(() => app.removeListener('browser-window-blur', blurChanged));
    if (powerMonitor && typeof powerMonitor.on === 'function') {
      for (const event of ['suspend', 'resume']) {
        powerMonitor.on(event, resetRendererHealth);
        _lifecycleDisposers.push(() => powerMonitor.removeListener(event, resetRendererHealth));
      }
    }
    registerEmergencyShortcut();
  }
  function dispose() {
    if (_disposed) return;
    _setOverlayInputIgnored(true);
    if (viewport?.input && isCurrent(mainWindow)) mainWindow.hide();
    _disposed = true;
    releaseWindowResources();
    for (const release of _lifecycleDisposers.splice(0)) release();
    for (const release of _ipcDisposers.splice(0)) release();
    app.removeListener('will-quit', dispose);
  }
  function onIpc(channel, listener) {
    ipcMain.on(channel, listener);
    _ipcDisposers.push(() => ipcMain.removeListener(channel, listener));
  }
  function handleIpc(channel, listener) {
    ipcMain.handle(channel, listener);
    _ipcDisposers.push(() => ipcMain.removeHandler(channel));
  }
  let _lastOverlayRects = [];
  let _lastVisualRects = [];
  let _overlayHiddenByUser = false;
  let panelDismissed = false;
  let _appliedOverlayShape = [];
  let _overlayShapeEnabled = false;
  let _overlayShapeReported = false;
  let _overlayShapeRevision = 0;
  let _overlayAwaitingShape = true;
  let _overlayInputRects = [];
  let _overlayPetPriorityRects = [];
  let _nativeCompanionInput = false;
  let _lastPointerOnlyReport = false;
  let _pointerOnly = false;
  let _overlayInputIgnored = null;
  let _macKeyboardRects = [];
  let _macFocusable = false;
  let _overlayDragging = false;
  let _overlayInputGuardTimer = null;
  let _initialPaintReady = false;

  /*
   * Clip unused compositor regions at the native window boundary to prevent stale
   * layered-window pixels from appearing over the desktop.
   */
  function _overlayContentSize() {
    if (!mainWindow || mainWindow.isDestroyed()) return { width: 1, height: 1 };
    const b = (viewport || mainWindow).getContentBounds();
    return { width: b.width, height: b.height };
  }

  let _displayGeometryKey = '';
  let _displayGeometryRevision = 0;
  function _overlayDisplayInfo() {
    // The renderer uses viewport coordinates without saving a replacement desktop anchor.
    const displays = waylandPanel ? [] : _overlayGeometry.localDisplays(screen, viewport || mainWindow);
    const key = JSON.stringify(displays);
    if (key !== _displayGeometryKey) {
      _idleProjection = null;
      _displayGeometryKey = key;
      _displayGeometryRevision++;
    }
    return { displays, displayRevision: _displayGeometryRevision };
  }

  function _setOverlayInputIgnored(ignore, point) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const next = !!ignore;
    const mac = process.platform === 'darwin';
    const keyboard = mac && !next && !!point &&
      (_macKeyboardRects === null || _overlayShape.containsPoint(_macKeyboardRects, point.x, point.y));
    const pointerOnly = !next && (_nativeCompanionInput || (waylandPanel && _lastPointerOnlyReport));
    try {
      if (viewport?.input && (!next || _overlayInputIgnored !== next)) viewport.input.set(next ? [] : viewport.targets);
      if (_overlayInputIgnored === next && _pointerOnly === pointerOnly && (!mac || _macFocusable === keyboard)) return;
      if (_overlayInputIgnored !== next) {
        // Windows' forwarded WM_MOUSEMOVE resets the native cursor (Electron #48035).
        if (!viewport?.input) mainWindow.setIgnoreMouseEvents(next, next ? { forward: process.platform !== 'win32' } : undefined);
        // Publish before changing focus, which can synchronously emit blur.
        _overlayInputIgnored = next;
      }
      if (mac) {
        // A pet/rail press needs mouse capture, not a key window. On macOS
        // BrowserWindow.blur() orders the entire shared overlay out and back.
        // Let real focus changes drive the blur handshake instead.
        if (_macFocusable !== keyboard) {
          _macFocusable = keyboard;
          mainWindow.setFocusable(keyboard);
        }
        return;
      }
      /*
         `setIgnoreMouseEvents(true)` only changes hit testing.  On Windows a
         transparent always-on-top overlay can still remain the native
         keyboard target after the pointer has been forwarded to a work
         window.  That leaves a child WebContentsView looking focused while
         real key input is delivered to the desktop overlay.  Park the
         overlay out of the focus chain whenever it is passive; make it
         focusable again only while the cursor is inside one of its own
         interactive regions.
      */
      if (typeof mainWindow.setFocusable === 'function') {
        // On Windows, disabling focus on a toolbar can synchronously deactivate
        // its sibling. Only restore the work window displaced by this call.
        const owner = next && process.platform === 'win32' ? BrowserWindow.getFocusedWindow?.() : null;
        // Arming a clipped X11 pet must not take keyboard focus from other apps.
        _pointerOnly = pointerOnly;
        if (pointerOnly) mainWindow.setFocusable(false);
        else mainWindow.setFocusable(!next);
        if (owner && owner !== mainWindow && !BrowserWindow.getFocusedWindow() &&
            !owner.isDestroyed() && owner.isVisible() && !owner.isMinimized() && getWorkWindows().includes(owner)) {
          owner.focus();
        }
      }
      // Redundant blur can activate another window on Windows.
      if (next && process.platform === 'win32' && !mainWindow.isFocused()) return;
      if (next && typeof mainWindow.blur === 'function') mainWindow.blur();
    } catch (e) {
      _overlayInputIgnored = null;
      if (mac) _macFocusable = null;
      console.error('[overlay] 鼠标穿透切换失败:', e && e.message || e);
    }
  }

  /*
   * Supplement native clipping with a main-process cursor guard for problematic
   * layered-window hit-testing. Without native shape support, the guard is the input
   * boundary for all component rectangles.
   */
  function _syncOverlayInputNow() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (_emergencyMode || _overlayAwaitingShape || !_overlayShapeEnabled || !mainWindow.isVisible() || !_overlayInputRects.length) {
      _setOverlayInputIgnored(true);
      return;
    }
    // A captured drag already owns input. Skip native cursor and DPI queries
    // until release, but never override the visibility and safety checks above.
    if (_overlayDragging) {
      _setOverlayInputIgnored(false);
      return;
    }
    // XWayland may stop updating the global pointer outside X11 surfaces.
    // Let the server deliver the first press inside the clipped controls.
    if (_nativeCompanionInput || waylandPanel) {
      _setOverlayInputIgnored(false);
      return;
    }
    // Native clipping limits painting, but multi-widget layered windows can still
    // retain keyboard focus or intercept transparent gaps. Guard every shape.
    try {
      const point = screen.getCursorScreenPoint();
      const local = _guardLocalPoint(point);
      /*
       * The desktop overlay is a full-screen transparent window. If a normal SoduWork
       * window is under the cursor outside a captured gesture, its controls win
       * except at exact pet/ring and rail-control targets. Drawing padding, gaps and passive bubbles
       * never gain that exception, including before native focus events arrive.
       */
      // Only ordinary hit regions need native work-window enumeration. Keep
      // checking those on every tick, since a window can move under the cursor.
      const inside = _overlayShape.containsPoint(_overlayInputRects, local.x, local.y);
      if (inside) _idleProjection = null;
      if (inside && !_overlayShape.containsPoint(_overlayPetPriorityRects, local.x, local.y) &&
          _isPointOverWorkWindow(point)) {
        _setOverlayInputIgnored(true);
        return;
      }
      _setOverlayInputIgnored(!inside, local);
    } catch (e) {
      /* Enable passthrough when global cursor position is unavailable rather than blocking other applications. */
      _idleProjection = null;
      _setOverlayInputIgnored(true);
    }
  }

  let _idleProjection = null;
  function _guardLocalPoint(point) {
    if (!screen.dipToScreenPoint || !screen.dipToScreenRect || platform !== 'win32') {
      return _overlayGeometry.localPoint(screen, viewport || mainWindow, point);
    }
    // Only a stationary cursor in a transparent gap can reuse the Windows
    // DPI conversion. Check actual bounds even before move/resize events,
    // and avoid a second bounds query while the pointer is moving.
    const previous = _idleProjection;
    const bounds = previous && previous.x === point.x && previous.y === point.y
      ? mainWindow.getContentBounds() : null;
    if (bounds && previous.bounds && bounds.x === previous.bounds.x && bounds.y === previous.bounds.y &&
        bounds.width === previous.bounds.width && bounds.height === previous.bounds.height) return previous.local;
    const local = _overlayGeometry.localPoint(screen, mainWindow, point, platform);
    _idleProjection = Number.isFinite(local.x) && Number.isFinite(local.y)
      ? { x: point.x, y: point.y, bounds: bounds && { ...bounds }, local } : null;
    return local;
  }

  function _isPointOverWorkWindow(point) {
    let windows = [];
    try { windows = getWorkWindows() || []; } catch (_) { return false; }
    return windows.some((win) => {
      if (!win || win === mainWindow || typeof win.isDestroyed !== 'function' || win.isDestroyed()) return false;
      if (typeof win.isVisible === 'function' && !win.isVisible()) return false;
      if (typeof win.isMinimized === 'function' && win.isMinimized()) return false;
      let bounds;
      try { bounds = typeof win.getBounds === 'function' ? win.getBounds() : win.getContentBounds?.(); }
      catch (_) { return false; }
      return !!bounds && point.x >= bounds.x && point.y >= bounds.y &&
        point.x < bounds.x + bounds.width && point.y < bounds.y + bounds.height;
    });
  }

  function _startOverlayInputGuard() {
    if (!_overlayInputRects.length) {
      _stopOverlayInputGuard();
      return;
    }
    if (_overlayInputGuardTimer || !mainWindow.isVisible()) return;
    _overlayInputGuardTimer = setInterval(() => {
      _syncOverlayInputNow();
    }, 40);
    if (typeof _overlayInputGuardTimer.unref === 'function') _overlayInputGuardTimer.unref();
  }

  function applyOverlayShape(rects, remember = true, visualRects = rects, petPriorityRects = []) {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    _idleProjection = null;
    const bounds = _overlayContentSize();
    const normalized = _overlayShape.normalize(rects, bounds);
    const visual = _overlayShape.normalize(visualRects, bounds);
    // Keep priority hit regions exact: native drawing padding must not reserve
    // adjacent work controls. Intersect them with accepted input regions.
    const priority = [];
    for (const rect of Array.isArray(petPriorityRects) ? petPriorityRects.slice(0, _overlayShape.MAX_RECTS) : []) {
      if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ||
          rect.width <= 0 || rect.height <= 0) continue;
      for (const input of normalized) {
        const x = Math.max(rect.x, input.x), y = Math.max(rect.y, input.y);
        const right = Math.min(rect.x + rect.width, input.x + input.width);
        const bottom = Math.min(rect.y + rect.height, input.y + input.height);
        if (right > x && bottom > y) priority.push({ x, y, width: right - x, height: bottom - y });
        if (priority.length >= _overlayShape.MAX_RECTS) break;
      }
      if (priority.length >= _overlayShape.MAX_RECTS) break;
    }
    if (!NATIVE_SHAPE) {
      /*
       * Dynamic passthrough stores component rectangles without applying a native shape. Report
       * successful region activation while keeping _appliedOverlayShape empty.
       */
      _overlayShapeEnabled = true;
      if (remember) { _lastOverlayRects = normalized; _lastVisualRects = visual; }
      _overlayInputRects = normalized;
      _overlayPetPriorityRects = priority;
      _startOverlayInputGuard();
      _syncOverlayInputNow();
      return true;
    }
    if (typeof mainWindow.setShape !== 'function') return false;
    // The pet and rail share a window. Arm only their separate targets,
    // never the enclosing desktop, passive feedback or keyboard panels.
    const contains = (v, p) => p.x >= v.x && p.y >= v.y &&
      p.x + p.width <= v.x + v.width && p.y + p.height <= v.y + v.height;
    const nativeInput = x11 && _lastPointerOnlyReport && !_overlayDragging &&
      visual.length > 0 && priority.length > 0 &&
      visual.every(v => v.width < bounds.width && v.height < bounds.height &&
        priority.some(p => contains(v, p))) &&
      priority.every(p => visual.some(v => contains(v, p)));
    const targets = nativeInput ? _overlayShape.normalize(priority, bounds) : normalized;
    // A changing hit silhouette must not move the window or clip its artwork.
    let applied = nativeInput ? targets : _overlayShape.resolve(visual, bounds);
    if (viewport?.input) applied = visual.length ? visual : _overlayShape.parking(bounds);
    try {
      // Lifecycle restores (remember=false) must reapply after show. Normal
      // renderer notifications need no native repaint when the region is unchanged.
      if (!remember || !_overlayShapeEnabled || !_overlayShape.equal(applied, _appliedOverlayShape)) {
        const local = viewport ? viewport.update(applied) : applied;
        if (!viewport?.input) mainWindow.setShape(local);
      }
      if (viewport?.input) viewport.targets = viewport.targetsFor(targets);
      _overlayShapeEnabled = true;
      if (remember) { _lastOverlayRects = normalized; _lastVisualRects = visual; }
      _appliedOverlayShape = applied;
      _nativeCompanionInput = nativeInput;
      _overlayInputRects = normalized;
      _overlayPetPriorityRects = priority;
      _startOverlayInputGuard();
      _syncOverlayInputNow();
      return true;
    } catch (e) {
      _overlayShapeEnabled = false;
      _nativeCompanionInput = false;
      _lastPointerOnlyReport = false;
      _overlayInputRects = [];
      _overlayPetPriorityRects = [];
      _setOverlayInputIgnored(true);
      console.error('[overlay] 原生区域裁剪失败:', e && e.message || e);
      return false;
    }
  }

  function parkOverlayShape(invalidate = false) {
    _lastPointerOnlyReport = false;
    _overlayDragging = false;
    if (invalidate) _overlayShapeRevision++;
    _overlayAwaitingShape = false;
    _lastOverlayRects = [];
    _lastVisualRects = [];
    _overlayShapeReported = false;
    applyOverlayShape([], false);
  }

  function setOverlayIdleInput() {
    _syncOverlayInputNow();
  }

  function notifyOverlayBlur() {
    _overlayDragging = false;
    if (!isCurrent(mainWindow) || _emergencyMode || _overlayAwaitingShape) return;
    // Keep the visible regions intact, but release input until the renderer has
    // dismissed transient panels and acknowledged this exact geometry revision.
    // Publish the pending state first: setFocusable/blur can synchronously reenter.
    _overlayAwaitingShape = true;
    _overlayShapeRevision++;
    _setOverlayInputIgnored(true);
    try { mainWindow.webContents.send('overlay-window-blur', _overlayShapeRevision); } catch (_e) { /* Application shutdown is in progress. */ }
  }






  let _overlayHiddenByWorkspace = false;
  let _workWindowFocused = false;
  let workspaceMaximized = false, petEnabled = false;
  let dockSuppressed = false, acrossSpaces = false;

  // The dock still yields to a maximized workspace. The companion shares its
  // native window, so only suppress the entire window when there is no companion.
  function syncCompanionLayer() {
    _overlayHiddenByWorkspace = workspaceMaximized && !petEnabled;
    if (!isCurrent(mainWindow)) return;
    const join = petEnabled && !_overlayHiddenByUser && !_emergencyMode && _rendererReady;
    if (process.platform === 'darwin' && join !== acrossSpaces) {
      mainWindow.setVisibleOnAllWorkspaces(join, { visibleOnFullScreen: join, skipTransformProcessType: true });
      acrossSpaces = join;
    }
    const suppressDock = workspaceMaximized && petEnabled;
    if (_rendererReady && suppressDock !== dockSuppressed) {
      dockSuppressed = suppressDock;
      mainWindow.webContents.send('overlay-dock-suppression', suppressDock);
    }
  }
  function _setOverlayTopmost(flag) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.setAlwaysOnTop(_overlayDragging || petEnabled || !!flag, overlayTopLevel());
  }
  function setWorkWindowFocused(focused) {
    const next = !!focused;
    if (_workWindowFocused === next) return;
    _workWindowFocused = next;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (next) {
      /* Keep desktop widgets visible above an ordinary workspace without taking its
         input. The cursor guard still gives overlapping work windows priority. */
      if (!_overlayDragging) _setOverlayInputIgnored(true);
      _setOverlayTopmost(true);
    } else if (!_overlayHiddenByWorkspace && !_emergencyMode) {
      _setOverlayTopmost(true);
      _syncOverlayInputNow();
    }
  }
  function setWorkspaceMaximized(maximized) {
    workspaceMaximized = !!maximized;
    syncCompanionLayer();
    syncOverlayVisibility();
  }

  let _crashCount = 0;
  let _crashWindowStart = now();

  /*
   * Layered recovery mechanisms keep a frozen, crashed, or paused transparent renderer from
   * blocking the desktop. Main-process shortcuts, tray controls, and watchdogs provide
   * independent escape paths.
   */

  /* Watchdog state. */
  const HEARTBEAT_TIMEOUT_MS = 20000;   // Require a 20-second heartbeat lapse before secondary checks.
  const READY_TIMEOUT_MS = 15000;      // Allow 15 seconds for startup readiness.
  const DOCUMENT_LOAD_TIMEOUT_MS = 60000; // A live renderer may still be loading local scripts.
  const STARTUP_TIMEOUT_REASON = '启动就绪超时（渲染进程可能启动失败）';
  const HEARTBEAT_CHECK_INTERVAL = 2000; // Heartbeat check interval.
  const HEARTBEAT_MISSES_REQUIRED = 2; // Require consecutive unresponsive samples to tolerate temporary stalls.
  const UNRESPONSIVE_GRACE_MS = 15000; // Delay emergency protection until unresponsive state persists for 15 seconds.
  let _lastHeartbeat = 0;              // Last received heartbeat time.
  let _rendererReady = false;          // Whether the renderer reported readiness.
  let _heartbeatMisses = 0;             // Consecutive unresponsive samples.
  let _rendererUnresponsive = false;    // Health state from Electron responsive and unresponsive events.
  let _heartbeatTimer = null;          // Heartbeat timer.
  let _readyTimer = null;              // Startup readiness timer.
  let _documentLoadDeadline = null;
  let _unresponsiveTimer = null;       // Cancelable delayed-passthrough timer.
  let _emergencyMode = false;          // Emergency passthrough state.

  /*
   * Emergency recovery forces passthrough, hides the overlay, notifies through the main
   * process, and marks emergency state. Tray restoration restarts renderer readiness checks.
   */
  function emergencyPassthrough(reason) {
    if (isCurrent(mainWindow) && !_emergencyMode) {
      try {
        _emergencyMode = true;
        _lastPointerOnlyReport = false;
        _overlayDragging = false;
        _overlayAwaitingShape = true;
        _overlayShapeRevision++;
        _lastOverlayRects = [];
        _lastVisualRects = [];
        _overlayInputRects = [];
        _overlayPetPriorityRects = [];
        _overlayShapeReported = false;
        // Force passthrough immediately.
        _setOverlayInputIgnored(true);
        // Hide the full-screen overlay.
        mainWindow.hide();
        console.error('[SAFETY] 紧急穿透已触发:', reason);

        // Notify independently of the renderer.
        try {
          if (Notification.isSupported()) {
            const n = new Notification({
              title: _nativeText('SoduWork 已紧急暂停'),
              body: _nativeText('原因：' + reason + '。点击托盘图标可恢复。'),
              silent: false
            });
            const owner = mainWindow;
            n.on('click', () => { if (isCurrent(owner)) recoverFromEmergency(); });
            n.show();
          }
        } catch (e) { /* Notification failure must not prevent recovery. */ }
      } catch (e) {
        console.error('[SAFETY] 紧急穿透执行失败:', e);
      }
    }
  }

  /*
   * Reload during recovery, then wait for readiness and visible content before restoring.
   */
  function recoverFromEmergency() {
    if (!isCurrent(mainWindow)) return;
    _emergencyMode = false;
    _rendererReady = false;
    resetRendererHealth();
    /*
     * Start a real navigation during recovery because an already-initialized page will not
     * send renderer-ready again. Main-document navigation rearms the watchdog.
     */
    _setOverlayInputIgnored(true);
    mainWindow.hide();
    mainWindow.reload();
    _setOverlayTopmost(true);
    startHeartbeatWatchdog();
  }

  /*
   * Register an OS-level emergency shortcut that remains available when the renderer is
   * frozen.
   */
  function registerEmergencyShortcut() {
    // Ctrl+Shift+X enables emergency passthrough.
    const ok = globalShortcut.register('CommandOrControl+Shift+X', () => {
      emergencyPassthrough('用户按下紧急快捷键 Ctrl+Shift+X');
    });
    if (!ok) {
      console.error('[SAFETY] 全局快捷键注册失败');
    }
    // Ctrl+Shift+R reloads the renderer as an alternate recovery action.
    const ok2 = globalShortcut.register('CommandOrControl+Shift+R', reload);
    if (ok) _lifecycleDisposers.push(() => globalShortcut.unregister('CommandOrControl+Shift+X'));
    if (ok2) _lifecycleDisposers.push(() => globalShortcut.unregister('CommandOrControl+Shift+R'));
    if (!ok2) {
      console.error('[SAFETY] 重载快捷键注册失败');
    }
  }

  /*
   * Check two-second heartbeats after readiness. Enter emergency passthrough only after a
   * prolonged lapse and consecutive Electron unresponsive checks; tolerate debugging and
   * temporary stalls.
   */
  function startHeartbeatWatchdog() {
    if (_heartbeatTimer) clearInterval(_heartbeatTimer);
    _lastHeartbeat = now();
    _heartbeatMisses = 0;
    _rendererUnresponsive = false;
    _heartbeatTimer = setInterval(() => {
      if (!_rendererReady) return; // Skip heartbeat checks before readiness.
      // Skip watchdog escalation while DevTools debugging may pause the renderer.
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.isDevToolsOpened()) {
        _lastHeartbeat = now();
        _heartbeatMisses = 0;
        return;
      }
      const elapsed = now() - _lastHeartbeat;
      if (elapsed <= HEARTBEAT_TIMEOUT_MS) {
        _heartbeatMisses = 0;
        return;
      }
      // Track renderer health through Electron's responsive and unresponsive events.
      // Use recorded event state rather than querying unsupported APIs.
      if (!_rendererUnresponsive) {
        _heartbeatMisses = 0;
        return;
      }
      _heartbeatMisses++;
      if (_heartbeatMisses >= HEARTBEAT_MISSES_REQUIRED) {
        emergencyPassthrough('心跳超时 ' + Math.round(elapsed / 1000) + 's（渲染进程可能卡死）');
        if (_heartbeatTimer) { clearInterval(_heartbeatTimer); _heartbeatTimer = null; }
      }
    }, HEARTBEAT_CHECK_INTERVAL);
  }

  function clearReadyWatchdog() {
    if (_readyTimer) clearTimeout(_readyTimer);
    _readyTimer = null;
  }

  // Give each startup signal a bounded wait. The overlay stays parked until both arrive.
  function startReadyWatchdog(reason, timeout = READY_TIMEOUT_MS) {
    clearReadyWatchdog();
    _readyTimer = setTimeout(() => {
      _readyTimer = null;
      emergencyPassthrough(reason);
    }, timeout);
  }









  function overlayTopLevel() {
    return process.platform === 'darwin' ? 'floating' : 'screen-saver';
  }

  const overlayFile = path.join(rendererRoot(), 'index.html');
  const overlayURL = pathToFileURL(overlayFile).href;
  function loadRenderer() { mainWindow.loadFile(overlayFile); }

  function trustedOverlayFrame(win, sender, frame) {
    return sender === win.webContents && !sender.isDestroyed() && frame &&
      frame === sender.mainFrame && !frame.detached && frame.url === overlayURL && sender.getURL() === overlayURL;
  }

  // backgroundThrottling:false keeps document.hidden false even after a native
  // hide. Let the initial document render and report its shape before pausing it.
  let companionVisible = null;
  function publishCompanionVisibility(win, rendererVisible) {
    if (!isCurrent(win) || !_rendererReady || (companionVisible === null &&
        (!_initialPaintReady || !_overlayShapeReported))) return;
    try {
      const visible = win.isVisible() && !win.isMinimized?.();
      if (visible === companionVisible && (typeof rendererVisible !== 'boolean' || rendererVisible === visible)) return;
      const sender = win.webContents;
      if (!trustedOverlayFrame(win, sender, sender.mainFrame)) return;
      sender.send('overlay-companion-visibility', visible);
      companionVisible = visible;
    } catch { /* A closing or navigating document needs no visibility update. */ }
  }

  function redrawOverlay() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (!mainWindow.isVisible()) return;             // Preserve explicit user hiding.
    // Repaint the existing surface. Repeated hide/show and topmost changes
    // can invalidate desktop watermark layers on managed Windows computers.
    applyOverlayShape(_lastOverlayRects, true, _lastVisualRects, _overlayPetPriorityRects);
    mainWindow.webContents.invalidate?.();
    setOverlayIdleInput();
  }

  function syncOverlayVisibility() {
    if (!isCurrent(mainWindow)) return;
    // A mapped transparent window is still a window to GNOME, even with a 1px shape.
    // Keep it unmapped until actual content is ready; transient non-interactive
    // feedback counts as content, but must not become a mouse target.
    // Some Wayland compositors defer the first paint until an opaque panel is mapped.
    if (viewport?.input?.pending || (!_initialPaintReady && !waylandPanel) || !_rendererReady || !_overlayShapeReported ||
        !_lastVisualRects.length || _overlayHiddenByUser || _overlayHiddenByWorkspace || _emergencyMode) {
      _overlayDragging = false;
      _setOverlayInputIgnored(true);
      if (mainWindow.isVisible()) mainWindow.hide();
      publishCompanionVisibility(mainWindow);
      return;
    }
    if (waylandPanel && mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) {
      if (waylandPanel) mainWindow.show(); // Wayland does not support showInactive.
      else mainWindow.showInactive();
      _setOverlayTopmost(true);
    }
    // A non-activating show can map the overlay without a matching show event.
    publishCompanionVisibility(mainWindow);
    setOverlayIdleInput();
  }

  function show() {
    _overlayHiddenByUser = false;
    panelDismissed = false;
    if (_emergencyMode) { recoverFromEmergency(); return; }
    syncCompanionLayer();
    syncOverlayVisibility();
  }

  function hide(fromPanel = false) {
    _overlayHiddenByUser = true;
    panelDismissed = fromPanel;
    syncCompanionLayer();
    syncOverlayVisibility();
  }

  function restorePanel() {
    if (!waylandPanel || quitting || _disposed || _emergencyMode) return;
    if (!isCurrent(mainWindow)) createWindow();
    if (panelDismissed) show();
  }









  function fixOverlayZoom(why) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const owner = mainWindow;
    const navigation = _navigationId;
    const wc = owner.webContents;
    wc.executeJavaScript('window.devicePixelRatio', true).then((dpr) => {
      if (!isCurrent(owner) || navigation !== _navigationId || wc.isDestroyed()) return;
      const cur = wc.getZoomFactor() || 1;
      // Shape rectangles and pointer events must share the renderer's DIP space.
      // The host stays on the primary monitor even when other displays exist.
      const sf = (screen.getPrimaryDisplay() || {}).scaleFactor || 1;
      const want = ((dpr || 1) / cur) / sf;
      if (Math.abs(want - cur) > 0.05) {
        wc.setZoomFactor(want);
      }
    }).catch(() => { /* Retry after renderer readiness. */ });
  }

  /* Keep desktop widgets on the primary display on every platform. Complete
     display metadata remains available to recognize legacy saved positions. */
  function _overlayDesktop() {
    return _overlayGeometry.primaryDesktop(screen);
  }

  function createWindow() {
    if (_disposed) throw new Error('Desktop overlay controller is disposed');
    if (isCurrent(mainWindow)) return mainWindow;
    _initialPaintReady = false;
    // Include system bars; renderer work areas keep the pet clear of them.
    const bounds = _overlayDesktop().bounds;
    const title = waylandPanel ? app.name : '';
    const initialBounds = x11 ? { width: 1, height: 1 } : bounds;

    const webPreferences = {
      preload: path.join(rendererRoot(), 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Keep rendering while unfocused or occluded so desktop animation remains active.
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required'
    };
    mainWindow = new BrowserWindow({
      ...(waylandPanel ? { width: Math.min(360, bounds.width), height: Math.min(440, bounds.height),
        useContentSize: true, autoHideMenuBar: true } : initialBounds),
      frame: waylandPanel,
      transparent: !waylandPanel,
      backgroundColor: waylandPanel ? '#f3f6fb' : '#00000000',
      thickFrame: false,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      enableLargerThanScreen: true,
      acceptFirstMouse: true,
      ...(process.platform === 'darwin' || waylandPanel ? { focusable: false } : {}),
      skipTaskbar: true,
      // Windows uses WS_EX_TOOLWINDOW; X11 uses an auxiliary window type.
      // Native Wayland ignores these hints, so empty surfaces must stay hidden.
      ...(!waylandPanel && ['win32', 'linux'].includes(process.platform) ? { type: 'toolbar' } : {}),
      alwaysOnTop: true,
      hasShadow: false,
      // Do not expose an unclipped full-screen surface during startup.
      show: false,
      title,
      icon: _appIcon(),
      webPreferences: x11 ? { sandbox: true } : webPreferences
    });
    if (x11) viewport = createViewport(mainWindow, bounds, webPreferences);

    /*
     * Park the native region at 1x1 before loading until renderer geometry arrives, including
     * on reload.
     */
    const owner = mainWindow;
    _initialPaintReady = false;
    parkOverlayShape();
    _overlayAwaitingShape = true;
    let navigationStarted = false;
    mainWindow.webContents.on('did-start-navigation', (event) => {
      // Each main document sends renderer-ready once. Its frames and fragment share that state.
      if (!isCurrent(owner) || !event.isMainFrame || event.isSameDocument) return;
      _navigationId++;
      companionVisible = null;
      dockSuppressed = false;
      if (_navigationId > 1) _overlayShapeRevision++;
      resetRendererHealth();
      _rendererReady = false;
      _documentLoadDeadline = now() + DOCUMENT_LOAD_TIMEOUT_MS;
      startReadyWatchdog(STARTUP_TIMEOUT_REASON);
      parkOverlayShape(navigationStarted);
      _overlayAwaitingShape = true;
      navigationStarted = true;
    });
    mainWindow.webContents.on('dom-ready', () => {
      if (!isCurrent(owner)) return;
      _documentLoadDeadline = null;
      if (!_rendererReady && !_emergencyMode) startReadyWatchdog(STARTUP_TIMEOUT_REASON);
      fixOverlayZoom('dom-ready');
    });
    // A hidden child view need not trigger a paint in its empty parent.
    const initialView = viewport ? owner.webContents : owner;
    initialView.once(viewport ? 'did-finish-load' : 'ready-to-show', () => {
      if (!isCurrent(owner)) return;
      _initialPaintReady = true;
      fixOverlayZoom('首帧');
      syncOverlayVisibility();
    });
    loadRenderer();

    /*
     * Keep the native title stable even when document.title changes.
     */
    mainWindow.webContents.on('page-title-updated', (e) => {
      e.preventDefault();
      if (isCurrent(owner)) mainWindow.setTitle(title);
    });
    mainWindow.setTitle(title);

    // Use native passthrough outside shaped regions; unsupported platforms use dynamic full-screen passthrough.
    setOverlayIdleInput();

    /* Restore native clipping after explicit tray or crash-recovery shows. */
    mainWindow.on('hide', () => {
      if (!isCurrent(owner)) return;
      _stopOverlayInputGuard();
      _setOverlayInputIgnored(true);
      publishCompanionVisibility(owner);
    });
    mainWindow.on('show', () => {
      if (!isCurrent(owner)) return;
      _startOverlayInputGuard();
      publishCompanionVisibility(owner);
      later(() => {
        if (!isCurrent(owner) || _emergencyMode) return;
        if (!applyOverlayShape(_lastOverlayRects, false, _lastVisualRects, _overlayPetPriorityRects)) setOverlayIdleInput();
        syncOverlayVisibility();
      }, 0, owner);
    });

    // Always on top: use screen-saver on Windows to stay above the taskbar, and floating on macOS, for overlay and main windows.

    _setOverlayTopmost(true);

    mainWindow.on('blur', () => {
      if (!isCurrent(owner)) return;
      // The revision handshake releases input without clipping the visible dock.
      notifyOverlayBlur();
    });

    /*
     * Recheck overlay bounds after display changes and startup so resolution or DPI
     * transitions cannot leave edge-aligned components off screen.
     */
    const publishOverlayDisplays = () => {
      if (!isCurrent(owner)) return;
      try { owner.webContents.send('overlay-displays-changed', _overlayDisplayInfo()); }
      catch (_e) { /* The renderer may have closed during a display transition. */ }
    };
    let lastNativeGeometryKey = JSON.stringify(owner.getContentBounds());
    const nativeGeometryChanged = () => {
      if (!isCurrent(owner) || viewport) return;
      _idleProjection = null;
      const key = JSON.stringify(owner.getContentBounds());
      if (key === lastNativeGeometryKey) return;
      lastNativeGeometryKey = key;
      // macOS can adjust a shown window's origin without a screen metrics event.
      // Park stale hit regions until the renderer acknowledges the new geometry.
      if (_overlayShapeReported) notifyOverlayBlur();
      publishOverlayDisplays();
    };
    owner.on('move', nativeGeometryChanged);
    owner.on('resize', nativeGeometryChanged);
    const fitToScreen = () => {
      if (!isCurrent(owner)) return;
      _idleProjection = null;
      if (waylandPanel) {
        fixOverlayZoom('display-metrics');
        publishOverlayDisplays();
        return;
      }
      const desktop = _overlayDesktop();
      if (viewport) {
        viewport.input?.resetScale();
        if (!_overlayShape.equal([desktop.bounds], [viewport.getContentBounds()])) {
          notifyOverlayBlur();
          try {
            const parked = _overlayShape.parking(desktop.bounds);
            const local = viewport.update(parked, desktop.bounds);
            if (!viewport.input) mainWindow.setShape(local);
            _appliedOverlayShape = parked;
          } catch (error) {
            console.error('[overlay] Display change failed:', error.message);
            emergencyPassthrough('桌面组件的原生区域初始化失败');
            return;
          }
        }
        fixOverlayZoom('display-metrics');
        publishOverlayDisplays();
        return;
      }
      const b = desktop.pixels || desktop.bounds;
      const w = desktop.pixels ? screen.dipToScreenRect(mainWindow, mainWindow.getBounds()) : mainWindow.getBounds();
      if (['x', 'y', 'width', 'height'].some(key => Math.abs(w[key] - b[key]) > 3)) {
        mainWindow.setBounds(desktop.bounds);
        /* Recompute regions for the new client coordinates without hiding the window. */
        redrawOverlay();
      }
      /* Recheck mixed-DPI state after display or scale changes. */
      fixOverlayZoom('display-metrics');
      /* Dock/taskbar and primary-display changes need not resize the host. */
      publishOverlayDisplays();
    };
    screen.on('display-metrics-changed', fitToScreen);
    screen.on('display-added', fitToScreen);
    screen.on('display-removed', fitToScreen);
    _windowDisposers.push(() => {
      for (const event of ['display-metrics-changed', 'display-added', 'display-removed']) {
        screen.removeListener(event, fitToScreen);
      }
    });
    later(fitToScreen, 3000, owner);      // Verify startup bounds after transitional display values settle.

    // Keep the renderer available for tray changes when the workspace is closed.
    const dismiss = (e) => {
      if (!isCurrent(owner) || quitting) return;
      e.preventDefault();
      if (!_overlayHiddenByUser) hide(waylandPanel);
    };
    mainWindow.on('minimize', dismiss);
    if (waylandPanel) mainWindow.on('close', dismiss);

    mainWindow.on('closed', () => {
      if (mainWindow !== owner) return;
      viewport = null;
      releaseWindowResources();
      _navigationId++;
      _rendererReady = false;
      _rendererUnresponsive = false;
      _emergencyMode = false;
      mainWindow = null;
      _lastOverlayRects = [];
      _lastVisualRects = [];
      _appliedOverlayShape = [];
      _overlayInputRects = [];
      _overlayPetPriorityRects = [];
      _overlayInputIgnored = null;
      _nativeCompanionInput = false;
      _lastPointerOnlyReport = false;
      _pointerOnly = false;
      _macKeyboardRects = [];
      _macFocusable = false;
      _overlayDragging = false;
      _overlayShapeEnabled = false;
      _overlayShapeReported = false;
      _overlayShapeRevision = 0;
      _overlayAwaitingShape = false;
      _workWindowFocused = false;
      acrossSpaces = false;
      petEnabled = false;
      _overlayHiddenByWorkspace = workspaceMaximized;
    });

    /*
     * Enter emergency passthrough immediately after renderer failure because renderer-owned
     * hit-testing no longer runs.
     */
    mainWindow.webContents.on('render-process-gone', (event, details) => {
      if (!isCurrent(owner)) return;
      const reason = details.reason || 'unknown';
      console.error('[SAFETY] 渲染进程崩溃:', reason);
      // Hide the crashed overlay through emergency passthrough.
      emergencyPassthrough('渲染进程崩溃: ' + reason);
      if (reason === 'clean-exit') return;   // Do not reload after intentional shutdown.
      // Limit automatic crash recovery within a five-minute window; after repeated crashes, leave recovery to the tray.
      const crashedAt = now();
      if (crashedAt - _crashWindowStart > 5 * 60 * 1000) { _crashCount = 0; _crashWindowStart = crashedAt; }
      _crashCount++;
      if (_crashCount > 3) {
        console.error('[SAFETY] 短时间崩溃过多，停止自动重载，请从托盘「强制重载」恢复');
        return;
      }
      const navigation = _navigationId;
      later(() => {
        if (_emergencyMode && navigation === _navigationId) recoverFromEmergency();
      }, 800 * _crashCount, owner); // Skip automatic reload if manual recovery already started navigation.
    });

    /*
     * Handle Electron renderer responsiveness events.
     */
    mainWindow.webContents.on('unresponsive', () => {
      if (!isCurrent(owner)) return;
      _rendererUnresponsive = true;
      console.error('[SAFETY] 渲染进程无响应');
      // Require 15 seconds of continuous unresponsiveness before emergency passthrough.
      if (_unresponsiveTimer) clearTimeout(_unresponsiveTimer);
      _unresponsiveTimer = setTimeout(() => {
        _unresponsiveTimer = null;
        if (mainWindow && !mainWindow.isDestroyed() && _rendererUnresponsive) {
          emergencyPassthrough('渲染进程持续无响应');
        }
      }, UNRESPONSIVE_GRACE_MS);
    });
    // Cancel pending protection when the renderer responds again.
    mainWindow.webContents.on('responsive', () => {
      if (!isCurrent(owner)) return;
      _rendererUnresponsive = false;
      _heartbeatMisses = 0;
      if (_unresponsiveTimer) { clearTimeout(_unresponsiveTimer); _unresponsiveTimer = null; }
    });

    // Open DevTools only when development flags or environment settings request it.
    const isDev = process.env.SODUWORK_DEV === '1' || process.argv.includes('--remote-debugging-port=9222');
    if (isDev) {
      mainWindow.webContents.openDevTools({ mode: 'detach' });
    }

    startHeartbeatWatchdog();
    return mainWindow;
  }

  /* ----- Overlay IPC ----- */
  // Window-control IPC.
  onIpc('window-close', () => {
    // Hide to the tray instead of closing.
    hide();
  });

  onIpc('window-minimize', () => {
    hide();
  });

  onIpc('window-companion-layer', (event, enabled) => {
    if (!isCurrent(mainWindow) || !trustedOverlayFrame(mainWindow, event.sender, event.senderFrame) ||
        typeof enabled !== 'boolean') return;
    petEnabled = enabled;
    syncCompanionLayer();
    if (petEnabled && !_emergencyMode && !mainWindow.isAlwaysOnTop?.()) _setOverlayTopmost(true);
    syncOverlayVisibility();
  });

  onIpc('window-set-always-on-top', (event, flag) => {
    /*
     * Apply overlay stacking requests only to the desktop overlay; native workspace windows
     * must not become always-on-top.
     */
    if (event.sender !== (mainWindow && mainWindow.webContents)) return;
    _setOverlayTopmost(flag);
  });

  onIpc('window-move', (event, x, y) => {
    // The clipped host follows the accepted input regions only.
    if (mainWindow && !viewport) mainWindow.setPosition(Math.round(x), Math.round(y));
  });

  onIpc('window-set-ignore-mouse-events', (event, ignore, opts) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    /* Emergency protection overrides renderer requests to disable passthrough. */
    if ((_emergencyMode || _overlayAwaitingShape) && !ignore) return;
    /* Renderer requests may trigger reevaluation but cannot disable native parking or input guards. */
    if (_overlayShapeEnabled) _syncOverlayInputNow();
    else _setOverlayInputIgnored(ignore);
  });

  onIpc('window-set-overlay-dragging', (event, dragging) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    const next = !!dragging;
    if (next && (_emergencyMode || _overlayAwaitingShape || !_overlayShapeReported || !mainWindow.isVisible())) return;
    if (_overlayDragging === next) return;
    _idleProjection = null;
    _overlayDragging = next;
    if (next) {
      /* The renderer entered drag mode. Keep input and stacking stable while the pet or rail is
         dragged so work-window or display boundaries cannot cut the drag short. */
      _setOverlayInputIgnored(false);
      _setOverlayTopmost(true);
    } else {
      _setOverlayTopmost(true);
      // The renderer can publish its settled geometry before releasing capture.
      if (x11 && _lastPointerOnlyReport && !_overlayAwaitingShape && !_emergencyMode && _overlayShapeEnabled) {
        applyOverlayShape(_lastOverlayRects, true, _lastVisualRects, _overlayPetPriorityRects);
      }
      _syncOverlayInputNow();
    }
  });

  /*
   * Validate visible interactive rectangles from the trusted overlay sender before applying
   * native regions; workspace windows cannot change the overlay shape.
   */
  onIpc('window-set-overlay-shape', (event, rects, revision, visualRects = rects, petPriorityRects = [], keyboardRects) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    if (_emergencyMode) return;
    // Only the first navigation accepts legacy reports without a revision.
    if (revision === undefined && _overlayShapeRevision === 0) revision = 0;
    if (revision !== _overlayShapeRevision) return;
    if (process.platform === 'darwin') {
      // Older renderers supplied no keyboard map. An explicit empty map means
      // every surface is pointer-only, including drag tiles and rail padding.
      _macKeyboardRects = keyboardRects === undefined ? null : _overlayShape.normalize(keyboardRects, _overlayContentSize());
    }
    _lastPointerOnlyReport = (x11 || waylandPanel) && (Array.isArray(keyboardRects) ? keyboardRects.length === 0 :
      keyboardRects === undefined && petEnabled && visualRects?.length === 1);
    if (applyOverlayShape(rects, true, visualRects, petPriorityRects)) {
      _overlayShapeReported = true;
      if (_rendererReady) clearReadyWatchdog();
      if (revision === _overlayShapeRevision) _overlayAwaitingShape = false;
      _syncOverlayInputNow();
      syncOverlayVisibility();
    }
    else emergencyPassthrough('桌面组件的原生区域初始化失败');
  });

  handleIpc('window-get-overlay-shape', (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return null;
    return {
      supported: NATIVE_SHAPE && typeof mainWindow.setShape === 'function',
      enabled: _overlayShapeEnabled,
      reported: _overlayShapeReported,
      revision: _overlayShapeRevision,
      awaitingShape: _overlayAwaitingShape,
      requested: _lastOverlayRects,
      petPriorityRects: _overlayPetPriorityRects,
      visual: _lastVisualRects,
      applied: _appliedOverlayShape,
      bounds: _overlayContentSize(),
      ..._overlayDisplayInfo(),
    };
  });

  // Read only on demand for the visible desktop companion. Keep cursor data out
  // of renderer broadcasts and use the same local DIP coordinates as hit testing.
  handleIpc('window-get-companion-input', event => {
    if (waylandPanel) return null;
    try {
      const win = mainWindow;
      if (!isCurrent(win) || !_rendererReady ||
          !_initialPaintReady || !_overlayShapeReported || _overlayAwaitingShape ||
          _emergencyMode || _overlayHiddenByUser || _overlayHiddenByWorkspace ||
          !win.isVisible() || win.isMinimized?.()) return null;
      if (!trustedOverlayFrame(win, event.sender, event.senderFrame)) return null;
      const idleSeconds = powerMonitor?.getSystemIdleTime?.();
      if (!Number.isFinite(idleSeconds) || idleSeconds < 0) return null;
      const point = screen.getCursorScreenPoint();
      if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) return null;
      const { x, y } = _overlayGeometry.localPoint(screen, viewport || win, point);
      return Number.isFinite(x) && Number.isFinite(y) ? { x, y, idleSeconds } : null;
    } catch { return null; }
  });

  handleIpc('window-get-bounds', () => {
    if (viewport) return viewport.getContentBounds();
    if (mainWindow) return mainWindow.getBounds();
    return null;
  });

  /*
   * Update heartbeat time from the renderer's periodic IPC.
   */
  onIpc('renderer-heartbeat', (event, rendererVisible) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    resetRendererHealth();
    // Repair a missed notification or delayed native transition without waking a hidden window.
    publishCompanionVisibility(mainWindow, rendererVisible);
    if (_documentLoadDeadline !== null && !_emergencyMode) {
      // Only a loading document gets more time. Heartbeats cannot move its final deadline.
      const remaining = _documentLoadDeadline - now();
      if (remaining > 0) startReadyWatchdog(STARTUP_TIMEOUT_REASON, Math.min(remaining, READY_TIMEOUT_MS));
    }
  });

  onIpc('renderer-ready', (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    if (_rendererReady || _emergencyMode) return;
    _documentLoadDeadline = null;
    _rendererReady = true;
    syncCompanionLayer();
    if (_overlayShapeReported) clearReadyWatchdog();
    else startReadyWatchdog('桌面组件区域未完成初始化');
    resetRendererHealth();
    syncOverlayVisibility();
    console.log('[SAFETY] 渲染进程已就绪');
  });

  /* Read emergency-mode status. */
  handleIpc('safety-is-emergency', () => {
    return _emergencyMode;
  });


  app.on('will-quit', dispose);
  return Object.freeze({
    get window() { return mainWindow; },
    get emergency() { return _emergencyMode; },
    get noticeAvailable() {
      return isCurrent(mainWindow) && _rendererReady && !_overlayAwaitingShape &&
        !_emergencyMode && !_overlayHiddenByUser && !_overlayHiddenByWorkspace && mainWindow.isVisible();
    },
    get toastAvailable() {
      // A toast's first visual report may reveal an otherwise empty overlay.
      return isCurrent(mainWindow) && _rendererReady && !_overlayAwaitingShape &&
        !_emergencyMode && !_overlayHiddenByUser && !_overlayHiddenByWorkspace;
    },
    start, createWindow, reload, show, hide, restorePanel, emergencyPassthrough, recoverFromEmergency,
    notifyBlur: notifyOverlayBlur, setWorkspaceMaximized, setWorkWindowFocused, dispose,
  });
}

module.exports = { create };
