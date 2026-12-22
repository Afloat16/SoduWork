'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const _overlayShape = require('./overlay-shape');
const _overlayGeometry = require('./overlay-geometry.cjs');

/*
 * Use native shape clipping only on supported platforms. Where setShape is ineffective, a
 * main-process cursor guard controls full-screen passthrough from component rectangles.
 */
const NATIVE_SHAPE = process.platform === 'win32' || process.platform === 'linux';

// Owns only the desktop pet/dock overlay. Work windows remain independent.
function create({ app, BrowserWindow, ipcMain, screen, globalShortcut, Notification,
  powerMonitor, getRendererRoot: rendererRoot, getIcon: _appIcon, translate: _nativeText,
  getWorkWindows = () => [], timers = globalThis, now = Date.now }) {
  const setTimeout = timers.setTimeout.bind(timers), clearTimeout = timers.clearTimeout.bind(timers);
  const setInterval = timers.setInterval.bind(timers), clearInterval = timers.clearInterval.bind(timers);
  let mainWindow = null;

  let _started = false;
  let _disposed = false;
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
  let _appliedOverlayShape = [];
  let _overlayShapeEnabled = false;
  let _overlayShapeReported = false;
  let _overlayShapeRevision = 0;
  let _overlayAwaitingShape = true;
  let _overlayInputRects = [];
  let _overlayPetPriorityRects = [];
  let _overlayInputIgnored = null;
  let _overlayDragging = false;
  let _overlayInputGuardTimer = null;
  let _initialPaintReady = false;

  /*
   * Clip unused compositor regions at the native window boundary to prevent stale
   * layered-window pixels from appearing over the desktop.
   */
  function _overlayContentSize() {
    if (!mainWindow || mainWindow.isDestroyed()) return { width: 1, height: 1 };
    const b = mainWindow.getContentBounds();
    return { width: b.width, height: b.height };
  }

  let _displayGeometryKey = '';
  let _displayGeometryRevision = 0;
  function _overlayDisplayInfo() {
    const displays = _overlayGeometry.localDisplays(screen, mainWindow);
    const key = JSON.stringify(displays);
    if (key !== _displayGeometryKey) {
      _displayGeometryKey = key;
      _displayGeometryRevision++;
    }
    return { displays, displayRevision: _displayGeometryRevision };
  }

  function _setOverlayInputIgnored(ignore) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const next = !!ignore;
    if (_overlayInputIgnored === next) return;
    try {
      // Windows' legacy forwarded WM_MOUSEMOVE path resets the native cursor
      // over other windows (Electron #48035) and can retain stale HWND hooks.
      // Our main-process guard already detects entry without renderer events.
      mainWindow.setIgnoreMouseEvents(next, next ? { forward: process.platform !== 'win32' } : undefined);
      // Publish the transition before changing focus.  Electron may emit the
      // blur callback synchronously when a passive overlay is parked; the
      // callback must see the new state instead of recursively entering here.
      _overlayInputIgnored = next;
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
        mainWindow.setFocusable(!next);
        if (owner && owner !== mainWindow && !BrowserWindow.getFocusedWindow() &&
            !owner.isDestroyed() && owner.isVisible() && !owner.isMinimized() && getWorkWindows().includes(owner)) {
          owner.focus();
        }
      }
      // Redundant blur can activate another window on Windows and order the
      // overlay out and back on macOS. A real click still releases focus.
      if (next && (process.platform === 'darwin' || process.platform === 'win32') && !mainWindow.isFocused()) return;
      if (next && typeof mainWindow.blur === 'function') mainWindow.blur();
    } catch (e) {
      _overlayInputIgnored = null;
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
    // Native clipping limits painting, but multi-widget layered windows can still
    // retain keyboard focus or intercept transparent gaps. Guard every shape.
    try {
      const point = screen.getCursorScreenPoint();
      const local = _overlayGeometry.localPoint(screen, mainWindow, point);
      /*
       * The desktop overlay is a full-screen transparent window. If a normal SoduWork
       * window is under the cursor outside a captured gesture, its controls win
       * except at exact pet/ring and rail-control targets. Drawing padding, gaps and passive bubbles
       * never gain that exception, including before native focus events arrive.
       */
      const onTarget = _overlayShape.containsPoint(_overlayPetPriorityRects, local.x, local.y);
      if (_isPointOverWorkWindow(point) && !onTarget) {
        _setOverlayInputIgnored(true);
        return;
      }
      const inside = _overlayShape.containsPoint(
        _overlayInputRects, local.x, local.y);
      _setOverlayInputIgnored(!inside);
    } catch (e) {
      /* Enable passthrough when global cursor position is unavailable rather than blocking other applications. */
      _setOverlayInputIgnored(true);
    }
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
    if (_overlayInputGuardTimer) return;
    _overlayInputGuardTimer = setInterval(() => {
      _syncOverlayInputNow();
    }, 40);
    if (typeof _overlayInputGuardTimer.unref === 'function') _overlayInputGuardTimer.unref();
  }

  function applyOverlayShape(rects, remember = true, visualRects = rects, petPriorityRects = []) {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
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
    const applied = _overlayShape.resolve(visual, bounds);
    try {
      // Lifecycle restores (remember=false) must reapply after show. Normal
      // renderer notifications need no native repaint when the region is unchanged.
      if (!remember || !_overlayShapeEnabled || !_overlayShape.equal(applied, _appliedOverlayShape)) {
        mainWindow.setShape(applied);
      }
      _overlayShapeEnabled = true;
      if (remember) { _lastOverlayRects = normalized; _lastVisualRects = visual; }
      _appliedOverlayShape = applied;
      _overlayInputRects = normalized;
      _overlayPetPriorityRects = priority;
      _startOverlayInputGuard();
      _syncOverlayInputNow();
      return true;
    } catch (e) {
      _overlayShapeEnabled = false;
      _overlayInputRects = [];
      _overlayPetPriorityRects = [];
      _setOverlayInputIgnored(true);
      console.error('[overlay] 原生区域裁剪失败:', e && e.message || e);
      return false;
    }
  }

  function parkOverlayShape(invalidate = false) {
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
  function publishCompanionVisibility(win) {
    if (!isCurrent(win) || !_rendererReady || (companionVisible === null &&
        (!_initialPaintReady || !_overlayShapeReported))) return;
    try {
      const visible = win.isVisible() && !win.isMinimized?.();
      if (visible === companionVisible) return;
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
    if (!_initialPaintReady || !_rendererReady || !_overlayShapeReported ||
        !_lastVisualRects.length || _overlayHiddenByUser || _overlayHiddenByWorkspace || _emergencyMode) {
      _overlayDragging = false;
      _setOverlayInputIgnored(true);
      if (mainWindow.isVisible()) mainWindow.hide();
      else publishCompanionVisibility(mainWindow); // Initially hidden windows have no hide event.
      return;
    }
    if (!mainWindow.isVisible()) {
      mainWindow.showInactive();
      _setOverlayTopmost(true);
    }
    setOverlayIdleInput();
  }

  function show() {
    _overlayHiddenByUser = false;
    if (_emergencyMode) { recoverFromEmergency(); return; }
    syncCompanionLayer();
    syncOverlayVisibility();
  }

  function hide() {
    _overlayHiddenByUser = true;
    syncCompanionLayer();
    syncOverlayVisibility();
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
    const { x: dispX, y: dispY, width: screenWidth, height: screenHeight } = _overlayDesktop().bounds;

    mainWindow = new BrowserWindow({
      width: screenWidth,
      height: screenHeight,
      x: dispX,
      y: dispY,
      frame: false,
      transparent: true,
      /*
       * Set an explicitly transparent background; transparent:true alone permits transparency
       * but does not replace the default background color.
       */
      backgroundColor: '#00000000',




      thickFrame: false,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      enableLargerThanScreen: true,
      acceptFirstMouse: true,
      skipTaskbar: true,
      // Windows uses WS_EX_TOOLWINDOW; X11 uses an auxiliary window type.
      // Native Wayland ignores these hints, so empty surfaces must stay hidden.
      ...(['win32', 'linux'].includes(process.platform) ? { type: 'toolbar' } : {}),
      alwaysOnTop: true,
      hasShadow: false,
      // Do not expose an unclipped full-screen surface during startup.
      show: false,
      title: '',
      icon: _appIcon(),
      webPreferences: {
        preload: path.join(rendererRoot(), 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        // Keep rendering while unfocused or occluded so desktop animation remains active.
        backgroundThrottling: false,
        autoplayPolicy: 'no-user-gesture-required'   // Match the command-line autoplay policy for notification sounds.
      }
    });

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
    loadRenderer();

    /*
     * Keep the overlay title empty even when document.title changes.
     */
    mainWindow.webContents.on('page-title-updated', (e) => {
      e.preventDefault();
      if (isCurrent(owner)) mainWindow.setTitle('');
    });
    mainWindow.setTitle('');

    mainWindow.once('ready-to-show', () => {
      if (!isCurrent(owner)) return;
      _initialPaintReady = true;
      fixOverlayZoom('首帧');
      syncOverlayVisibility();
    });

    // Use native passthrough outside shaped regions; unsupported platforms use dynamic full-screen passthrough.
    setOverlayIdleInput();

    /* Restore native clipping after explicit tray or crash-recovery shows. */
    mainWindow.on('hide', () => publishCompanionVisibility(owner));
    mainWindow.on('show', () => {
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
      if (!isCurrent(owner)) return;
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
      const desktop = _overlayDesktop();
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

    // Hide instead of minimizing a skipTaskbar window so it remains recoverable.
    mainWindow.on('minimize', (e) => {
      e.preventDefault();
      if (isCurrent(owner)) {
        hide();
      }
    });

    // Closing this window exits the application through the tray-aware lifecycle.
    mainWindow.on('closed', () => {
      if (mainWindow !== owner) return;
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
    if (mainWindow) mainWindow.setPosition(Math.round(x), Math.round(y));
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
    _overlayDragging = next;
    if (next) {
      /* The renderer entered drag mode. Keep input and stacking stable while the pet or rail is
         dragged so work-window or display boundaries cannot cut the drag short. */
      _setOverlayInputIgnored(false);
      _setOverlayTopmost(true);
    } else {
      _setOverlayTopmost(true);
      _syncOverlayInputNow();
    }
  });

  /*
   * Validate visible interactive rectangles from the trusted overlay sender before applying
   * native regions; workspace windows cannot change the overlay shape.
   */
  onIpc('window-set-overlay-shape', (event, rects, revision, visualRects = rects, petPriorityRects = []) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    if (_emergencyMode) return;
    // Only the first navigation accepts legacy reports without a revision.
    if (revision === undefined && _overlayShapeRevision === 0) revision = 0;
    if (revision !== _overlayShapeRevision) return;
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
      const { x, y } = _overlayGeometry.localPoint(screen, win, point);
      return Number.isFinite(x) && Number.isFinite(y) ? { x, y, idleSeconds } : null;
    } catch { return null; }
  });

  handleIpc('window-get-bounds', () => {
    if (mainWindow) return mainWindow.getBounds();
    return null;
  });

  /*
   * Update heartbeat time from the renderer's periodic IPC.
   */
  onIpc('renderer-heartbeat', (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    resetRendererHealth();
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
    start, createWindow, reload, show, hide, emergencyPassthrough, recoverFromEmergency,
    notifyBlur: notifyOverlayBlur, setWorkspaceMaximized, setWorkWindowFocused, dispose,
  });
}

module.exports = { create };
