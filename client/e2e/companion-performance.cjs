'use strict';

// Local Electron microbenchmark. Run with node client/e2e/companion-performance.cjs.
// Uses the desktop renderer and synthetic pointer motion. Counts calls at the
// persistence and IPC boundaries without writing settings or touching a live Hub.
// Report timings for comparison on the same machine, never as a portable FPS gate.
const electron = require('electron');
if (!process.versions.electron) {
  const env = { ...process.env };
  for (const name of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE',
    'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[name];
  const child = require('node:child_process').spawnSync(electron, [__filename], {
    env, windowsHide: true, stdio: 'inherit', timeout: 150000,
  });
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}

const { app, BrowserWindow } = electron;
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-companion-timing-'));
const root = pathToFileURL(path.resolve(__dirname, '..') + path.sep).href;
const fixture = path.join(profile, 'fixture.html');
app.setPath('userData', profile);
fs.writeFileSync(fixture, `<!doctype html>
  <meta charset="utf-8"><base href="${root}">
  <link rel="stylesheet" href="components/pet/pet.css">
  <link rel="stylesheet" href="components/pet/companion.css">
  <div class="pet" id="pet"></div>
  <script>
    const pet = document.getElementById('pet');
    // Synthetic events have no OS pointer. Reproduce successful capture in the
    // renderer so its guarded drag tile path is exercised, not the fallback.
    pet.setPointerCapture = () => {};
    pet.releasePointerCapture = () => {};
    const cfg = { petVisible:true, petStyleId:'tianqing' };
    const bench = { shapes:0, saves:0 };
    function _syncSidebar() {}
    function saveCfg() { bench.saves++; }
    window.soduWorkAPI = {
      getCompanionInput: async () => bench.input,
      setOverlayShape() { bench.shapes++; },
      setOverlayDragging() {},
      setIgnoreMouseEvents() {},
    };
  </script>
  <script src="core/electron.js"></script>
  <script src="components/companion-3d/adapter.js"></script>
  <script src="components/pet/companion-registry.js"></script>
  <script src="components/pet/companion-renderer.js"></script>
  <script src="components/pet/companion-behavior.js"></script>
  <script src="components/pet/pet-ui.js"></script>
  <script src="components/pet/companion-host.js"></script>`);

async function measure() {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const next = () => new Promise(resolve => requestAnimationFrame(resolve));
  const summary = (points, duration) => {
    const gaps = points.slice(1).map((t, i) => t - points[i]).sort((a,b) => a-b);
    const ms = p => +(gaps[Math.floor((gaps.length-1)*p)] || 0).toFixed(1);
    return { fps: +(1000 * points.length / duration).toFixed(1), median: ms(.5), p95: ms(.95), max: ms(1) };
  };
  const rows = [], gl = WebGL2RenderingContext.prototype, ctx = CanvasRenderingContext2D.prototype;
  const clear = gl.clear, read = ctx.getImageData;
  let draws, moves, samples;
  gl.clear = function(...args) {
    if (draws && this.canvas.closest('#pet')) draws.push(performance.now());
    return clear.apply(this, args);
  };
  ctx.getImageData = function(...args) {
    if (this.canvas.width === 24 && this.canvas.height === 24) samples++;
    return read.apply(this, args);
  };
  let x = 160, y = 220;
  function pointer(type) {
    pet.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0,
      buttons: type === 'pointerup' ? 0 : 1, pointerId: 2, pointerType: 'mouse', clientX:x, clientY:y }));
  }
  // Measure the pointer event to style update, not the time to GPU presentation.
  let last, lastMove, lag, layoutMoves;
  new MutationObserver(() => {
    if (!moves || lastMove == null) return;
    const { left, top, translate } = pet.style;
    const layout = left + '/' + top;
    if (last.layout === layout && last.translate === translate) return;
    if (last.layout !== layout) layoutMoves++;
    last = { layout, translate };
    const now = performance.now();
    moves.push(now);
    lag.push(now - lastMove);
    lastMove = null;
  }).observe(pet, { attributes: true, attributeFilter: ['style'] });
  rememberOverlayDisplays({ displays: [{ id: 1, x: 0, y: 0, width: innerWidth, height: innerHeight, primary: true }] });
  // Canvas readback misses CSS opacity applied by the desktop container.
  function checkOpacity(id, phase) {
    const opacity = getComputedStyle(pet).opacity;
    if (opacity !== '1') throw Error(id + ' desktop opacity during ' + phase + ': ' + opacity);
  }
  const challenge = async (id, phase, ms) => {
    checkOpacity(id, phase);
    const dragging = phase === 'drag';
    const bounds = phase === 'look' && pet.getBoundingClientRect();
    const picture = pet.querySelector('.companion-picture');
    const turn = () => parseFloat(picture.style.getPropertyValue('--companion-turn'));
    let followed = false;
    const startX = x;
    if (dragging) pointer('pointerdown');
    const frames = [];
    draws = []; moves = []; samples = 0;
    last = { layout: pet.style.left + '/' + pet.style.top, translate: pet.style.translate };
    lastMove = null; lag = []; layoutMoves = 0;
    bench.shapes = bench.saves = 0;
    const start = await next();
    let t = start;
    while (t-start < ms) {
      frames.push(t);
      const k = (t-start)/ms;
      if (dragging) {
        x = Math.round(startX + k*600);
        y = Math.round(220 + Math.sin(k*6.28)*70);
        lastMove = performance.now();
        pointer('pointermove');
      }
      if (phase === 'look') {
        bench.input = {
          x: bounds.left + bounds.width * (0.5 + Math.cos(k*9)*0.6),
          y: bounds.top + bounds.height * (0.5 + Math.sin(k*9)*0.6),
          idleSeconds: 0
        };
        if (Math.abs(turn()) > 0) followed = true;
      }
      t = await next();
    }
    const during = bench.saves;
    const dragShapes = bench.shapes;
    if (dragging) pointer('pointerup');
    const elapsed = t-start;
    lag.sort((a,b) => a-b);
    rows.push({ id, phase, raf: summary(frames,elapsed), render: summary(draws,elapsed),
      ...(dragging ? { position:summary(moves,elapsed), savesDuring:during, savesAfter:bench.saves,
        layoutMoves, styleLagP95ms: Number(lag[Math.floor(lag.length * .95)]?.toFixed(2)) } : {}),
      shapes:dragShapes, samples });
    draws = moves = null;
    if (phase === 'look') {
      if (!followed) throw Error('No nearby gaze response for ' + id);
      bench.input = { x: innerWidth - 1, y: 0, idleSeconds: 0 };
      await delay(250);
      if (turn() !== 0) throw Error('Distant pointer kept gaze off center for ' + id);
    }
  };
  for (const id of ['soduwork-signature', 'red-panda', 'basketball-chick', 'office-hamster', 'tianqing', 'yaochuan', 'silver-boy', 'silver-girl']) {
    cfg.petStyleId = id;
    CompanionHost.sync('resting');
    checkOpacity(id, 'mount');
    setPetPos(125,220);
    x = 160; y = 220;
    bench.input = { x, y, idleSeconds:5 };
    const until = performance.now()+6000;
    while (!pet.querySelector('canvas')) {
      if (performance.now()>until) throw Error('No WebGL canvas for '+id);
      await delay(25);
    }
    await delay(1800);
    await challenge(id,'idle',1800);
    await challenge(id,'look',2200);
    CompanionHost.sync('working');
    await delay(1200);
    await challenge(id,'working',1800);
    CompanionHost.sync('resting');
    await delay(1100);
    await challenge(id,'drag',2500);
    await delay(550);
    checkOpacity(id, 'after drag');
    if (!pet.querySelector('canvas')) throw Error('WebGL context lost');
    if (Math.abs(cfg.hubX - (x-35)) > 1) throw Error('Incorrect final placement');
    if (!CompanionHost.hitRects(pet.getBoundingClientRect())?.length) throw Error('Missing hit region');
  }
  return rows;
}

async function run() {
  const win = new BrowserWindow({ show: false, width: 930, height: 480, useContentSize: true,
    webPreferences: { offscreen:true, backgroundThrottling:false, sandbox:true, contextIsolation:true } });
  try {
    const wc = win.webContents;
    wc.on('paint', () => {});
    wc.setFrameRate(60);
    wc.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']}, (_, done) => done({ cancel:true }));
    wc.on('console-message', e => { if (e.level === 'error') console.error(e.message); });
    await win.loadFile(fixture);
    wc.debugger.attach();
    await wc.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });
    const results = await wc.executeJavaScript(`(${measure.toString()})()`);
    console.log(JSON.stringify({ electron: process.versions.electron, webgl:app.getGPUFeatureStatus().webgl, results }));
    for (const row of results.filter(item => item.phase === 'working')) {
      if (!row.render.fps || row.render.fps < row.raf.fps * 0.8 || row.samples > 6) {
        throw Error('Continuous work dropped back to idle cadence: ' + JSON.stringify(row));
      }
    }
    for (const row of results.filter(item => item.phase === 'drag')) {
      if (!row.render.fps || !row.position.fps || row.layoutMoves !== 0 ||
          row.savesDuring !== 0 || row.savesAfter !== 1 ||
          row.samples !== 0 || !row.shapes || row.shapes > 12) {
        throw Error('Unexpected drag work for ' + row.id + ': ' + JSON.stringify(row));
      }
    }
  } finally {
    win.destroy();
  }
}
app.whenReady().then(run).then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
