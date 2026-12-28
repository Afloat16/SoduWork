'use strict';

// Run with node client/e2e/companion-3d.cjs. Isolated local files and offscreen
// Chromium only. No Hub, model, user profile, desktop input or network required.
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const name of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE',
    'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[name];
  const child = require('node:child_process').spawnSync(electron, [__filename, ...process.argv.slice(2)], {
    env, windowsHide: true, stdio: 'inherit', timeout: 90000,
  });
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}

const { app, BrowserWindow } = electron;
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-companion-3d-'));
const root = pathToFileURL(path.resolve(__dirname, '..') + path.sep).href;
const fixture = path.join(profile, 'fixture.html');
const dimensions = {
  'soduwork-signature': [144, 152], 'office-hamster': [144, 152],
  'red-panda': [136, 152], 'basketball-chick': [136, 152],
  tianqing: [96, 152], yaochuan: [96, 152],
  'silver-boy': [120, 152], 'silver-girl': [120, 152],
};
app.setPath('userData', profile);
// Permit WebGL 2 in an isolated, local-only test even on software-rendered CI.
app.commandLine.appendSwitch('enable-unsafe-swiftshader');
fs.writeFileSync(fixture, `<!doctype html>
  <meta charset="utf-8"><base href="${root}">
  <link rel="stylesheet" href="components/pet/companion.css">
  <style>body{margin:0;display:flex}section{position:relative;width:168px;height:240px}</style>
  <section id="overlay"></section><section id="preview"></section><section id="thumbnail"></section><section></section>
  <script src="components/companion-3d/adapter.js"></script>
  <script src="components/pet/companion-registry.js"></script>
  <script src="components/pet/companion-renderer.js"></script>`);

async function exercise(ids) {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  function check(value, message) { if (!value) throw new Error(message); }
  async function until(predicate, label) {
    const end = performance.now() + 8000;
    while (!predicate()) {
      if (performance.now() > end) throw new Error('Timed out waiting for ' + label);
      await delay(25);
    }
  }
  const overlay = document.getElementById('overlay');
  const preview = document.getElementById('preview');
  const thumbnail = document.getElementById('thumbnail');
  const probe = document.createElement('canvas');
  probe.width = probe.height = 32;
  const ctx = probe.getContext('2d', { willReadFrequently: true });
  const report = [];

  const registered = CompanionRegistry.list().filter(item => item.renderer === 'three');
  check(registered.length === ids.length && registered.every(item => ids.includes(item.id)), '3D model coverage');
  for (const id of ids) {
    const config = { petStyleId: id, _lastSkinId: 'bear-ruby' };
    const item = CompanionRegistry.current(config);
    check(item.id === id && item.renderer === 'three', 'Independent selection for ' + id);
    overlay.style.width = item.width + 'px';
    overlay.style.height = item.height + 'px';
    const samples = [];
    let previewSamples = 0;
    function onSilhouette(source) {
      if (!(source instanceof HTMLCanvasElement)) return;
      ctx.clearRect(0, 0, 32, 32);
      ctx.drawImage(source, 0, 0, 32, 32);
      const pixels = ctx.getImageData(0, 0, 32, 32).data;
      samples.push({ at: performance.now(), center: pixels[4 * (16 * 32 + 16) + 3], corner: pixels[3] });
    }
    const active = CompanionRegistry.mount(overlay, id, { onSilhouette });
    const detail = CompanionRegistry.mount(preview, id, { preview: true, onSilhouette(source) {
      if (source instanceof HTMLCanvasElement) previewSamples++;
    } });
    const card = CompanionRegistry.mount(thumbnail, id, { preview: true, thumbnail: true });
    await until(() => samples.length >= 3 && preview.querySelector('canvas'), id + ' rendered');
    const surface = overlay.querySelector('canvas');
    check(surface.clientWidth === item.width && surface.clientHeight === item.height, id + ' dimensions');
    const large = preview.querySelector('canvas');
    check(surface.width >= 2 * item.width && large.width >= large.clientWidth * 2 - 1, id + ' sampled detail');
    const thumb = thumbnail.querySelector('img');
    await thumb.decode();
    check(!thumbnail.querySelector('canvas') && thumb.naturalWidth, id + ' image thumbnail');
    check(item.clip.endsWith('.webp') && thumb.getAttribute('src') === item.clip, id + ' motion clip');
    check(samples[2].at - samples[0].at >= 780, id + ' sampling rate');
    for (const state of ['ready', 'working', 'complete', 'resting']) {
      const before = samples.length;
      active.setState(state);
      detail.setState(state);
      await until(() => samples.length > before, id + ' ' + state);
      check(overlay.querySelector('canvas') === surface, id + ' retained scene on state change');
    }
    check(samples.every(row => row.center && !row.corner), id + ' transparent silhouette');
    check(!previewSamples, id + ' preview did not read pixels');
    const count = samples.length;
    active.dispose();
    active.dispose();
    detail.dispose();
    card.dispose();
    await delay(450);
    check(!document.querySelector('canvas') && samples.length === count, id + ' cleanup');

    const errors = [];
    const actor = Companion3D.mount(overlay, id, { onError: error => errors.push(error.message) });
    await until(() => overlay.querySelector('canvas') || errors.length, id + ' remount');
    const hit = () => actor.hitTest(item.width / 2, item.height / 2);
    check(!errors.length && hit() && !actor.hitTest(1, 1), id + ' mesh picking');
    actor.pause();
    check(!hit(), id + ' paused picking');
    actor.resume();
    check(hit(), id + ' resumed picking');
    const gl = overlay.querySelector('canvas').getContext('webgl2');
    gl.getExtension('WEBGL_lose_context').loseContext();
    await until(() => errors.length, id + ' fallback');
    check(errors.length === 1 && !overlay.querySelector('canvas'), id + ' context loss cleanup');
    actor.dispose();
    report.push({ id, group: item.group, width: item.width, height: item.height, samples: count, previewSamples });
  }
  return report;
}

async function exerciseReducedMotion(ids) {
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) throw Error('Motion emulation unavailable');
  const holder = document.getElementById('thumbnail');
  const preview = document.getElementById('preview');
  for (const id of ids) {
    const item = CompanionRegistry.get(id);
    const card = CompanionRegistry.mount(holder, id, { preview: true, thumbnail: true });
    const image = holder.querySelector('img');
    await image.decode();
    if (holder.querySelector('canvas') || !image.naturalWidth || !item.portrait.endsWith('.png') ||
        image.getAttribute('src') !== item.portrait) throw Error(id + ' reduced-motion thumbnail');
    card.dispose();
    const detail = CompanionRegistry.mount(preview, id, { preview: true });
    const strip = preview.querySelector('img');
    await strip.decode();
    if (preview.querySelector('canvas') || !strip.naturalWidth || strip.getAttribute('src') !== item.poses ||
        strip.style.width !== '500%') throw Error(id + ' reduced-motion pose strip');
    for (const [index, state] of ['resting', 'ready', 'working', 'complete', 'sleep'].entries()) {
      if (state === 'sleep') {
        detail.setState('resting');
        detail.interact({ type: 'sleep' });
      } else detail.setState(state);
      if (strip.style.left !== -100 * index + '%' || preview.querySelector('canvas')) {
        throw Error(id + ' reduced-motion ' + state);
      }
    }
    detail.dispose();
  }
}

// Run the real scene at the original aspect ratio. Read the drawing buffer
// synchronously from onSilhouette, before Chromium discards the frame.
async function exerciseGestures(ids, saveFrames) {
  const errors = [];
  const frames = {};
  document.body.replaceChildren();
  document.body.style.cssText = 'display:grid;grid-template-columns:repeat(4,282px);justify-items:center';
  const actors = ids.map(id => {
    const root = document.createElement('section');
    document.body.append(root);
    const item = CompanionRegistry.get(id);
    root.style.width = Math.round(282 * item.width / item.height) + 'px';
    root.style.height = '282px';
    const probe = document.createElement('canvas');
    probe.width = item.width;
    probe.height = item.height;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    const stats = frames[id] = [];
    const animal = item.group === 'animal';
    const faceRadius = item.width * (animal ? 0.28 : id === 'yaochuan' ? 0.175 : 0.23);
    const actor = Companion3D.mount(root, id, {
      onError(error) { errors.push(error.message); },
      onSilhouette(canvas) {
        const { width, height } = probe;
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(canvas, 0, 0, width, height);
        const pixels = ctx.getImageData(0, 0, width, height).data;
        let count = 0, edge = 0, ySum = 0, irises = 0, irisX = 0;
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const at = (y * width + x) * 4;
            if (pixels[at + 3] < 100) continue;
            count++;
            ySum += y;
            // The short-bodied animals carry their eyes lower in the frame.
            // Shift the same 24%-high band below the ears and above props.
            if (Math.abs(x - width / 2) < faceRadius &&
                y < height * (animal ? 0.53 : 0.34) && y > height * (animal ? 0.29 : 0.14)) {
              const r = pixels[at], g = pixels[at + 1], b = pixels[at + 2];
              const eye = animal ? Math.max(r, g, b) < 65
                : id === 'yaochuan' ? r > g + 25 && r < 165 && g < 105 && b < 95
                : r < 72 && g < 160 && Math.min(g, b) - r > 25 && Math.max(g, b) - r > 38;
              if (eye) {
                irisX += x;
                irises++;
              }
            }
            if (!x || x === width - 1 || !y || y === height - 1) edge++;
          }
        }
        stats.push({ id, at: performance.now(), count, edge, irises,
          irisX: irisX / Math.max(irises, 1), cy: ySum / count, pixels });
      },
    });
    actor.setState('ready');
    return actor;
  });
  const captures = {};
  async function pose(name, event, duration) {
    if (event) actors.forEach(a => a.interact(event));
    const start = performance.now();
    while (Object.values(frames).some(rows => !rows.length || rows.at(-1).at < start + duration)) {
      if (errors.length || performance.now() - start > 5000) throw Error(name + ' ' + errors.join(', '));
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (saveFrames) console.log('capture-companion-' + name);
    captures[name] = Object.values(frames).map(rows => rows.at(-1));
    return captures[name].map(({ pixels, ...row }) => row);
  }
  const left = await pose('look-left', { type: 'look', x: -1, y: 0.8 }, 550);
  const right = await pose('look-right', { type: 'look', x: 1, y: -0.8 }, 550);
  const ready = await pose('ready', { type: 'look', x: 0, y: 0 }, 650);
  actors.forEach(a => a.setState('working'));
  await pose('working', null, 900);
  actors.forEach(a => a.setState('ready'));
  await pose('resume', null, 650);
  await pose('tap', { type: 'tap', repeat: false }, 180);
  await pose('cheer', { type: 'tap', repeat: true }, 280);
  await pose('drag', { type: 'drag', active: true }, 460);
  actors.forEach(a => a.interact({ type: 'drag', active: false }));
  actors.forEach(a => a.setState('resting'));
  const rest = await pose('rest', null, 1150);
  await pose('sleep', { type: 'sleep' }, 1150);
  await pose('wake', { type: 'wake' }, 780);
  await pose('mouth', { type: 'speech', active: true, mouth: 0.9 }, 250);
  actors.forEach(a => {
    a.interact({ type: 'reset' });
    a.setState('complete');
    if (a.interact({ type: 'sleep' })) throw Error('Sleep overrode completion');
  });
  await pose('complete', { type: 'reset' }, 500);
  actors.forEach(a => a.dispose());

  // Count substantial colour or coverage changes inside the silhouette.
  // A missing pose transition must not pass because a few highlights blinked.
  function changed(a, b) {
    return captures[a].map(({ pixels }, index) => {
      const other = captures[b][index];
      let moved = 0, union = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (Math.max(pixels[i + 3], other.pixels[i + 3]) < 100) continue;
        union++;
        if (Math.abs(pixels[i + 3] - other.pixels[i + 3]) > 80 ||
            Math.abs(pixels[i] - other.pixels[i]) + Math.abs(pixels[i + 1] - other.pixels[i + 1]) +
            Math.abs(pixels[i + 2] - other.pixels[i + 2]) > 110) moved++;
      }
      return moved / union;
    });
  }
  // Across a turn the shoulders must still meet the larger cheeks.
  // Check the narrowest continuous row through the centre of the silhouette.
  for (const [id, minWidth] of [['office-hamster', .39], ['red-panda', .34]]) {
    const { width, height } = CompanionRegistry.get(id);
    for (const pose of ['look-left', 'look-right', 'ready']) {
      const { pixels } = captures[pose][ids.indexOf(id)];
      for (let y = Math.round(.46 * height); y <= .67 * height; y++) {
        let l = width / 2, r = l;
        while (l > 0 && pixels[(width * y + l - 1) * 4 + 3] > 127) l--;
        while (r < width && pixels[(width * y + r) * 4 + 3] > 127) r++;
        if (r - l < minWidth * width) throw Error(id + ' narrow head/shoulder transition in ' + pose + ' at row ' + y);
      }
    }
  }
  const changes = {
    readyToWork: changed('ready', 'working'), workToRest: changed('working', 'rest'),
    readyToRest: changed('ready', 'rest'), restToSleep: changed('rest', 'sleep'),
  };

  // Verify actual head rotations separately from projected eye pixels. Looking
  // up corresponds to a negative rotation around the model's local X axis.
  const source = new URL('components/companion-3d/', document.baseURI);
  const { loadModel } = await import(new URL('scene.mjs', source));
  const models = await Promise.all(ids.map(loadModel));
  function headTurns({ Model }, state) {
    const model = new Model();
    function turn(sign) {
      for (let i = 0; i < 18; i++) model.update(1 / 30, { state, lookX: sign, lookY: -sign });
      const { x, y } = model.head.rotation;
      return [x, y];
    }
    if (state === 'idle') return [turn(-1), turn(1)];
    // Measure both directions relative to each character's neutral ready pose.
    const neutral = turn(0);
    return [-1, 1].map(sign => turn(sign).map((angle, axis) => angle - neutral[axis]));
  }
  const heads = models.map(model => headTurns(model, 'idle'));
  const readyHeads = models.map(model => headTurns(model, 'listening'));
  const invalid = Object.values(frames).flat().filter(row => row.edge || !row.count)
    .map(({ pixels, ...row }) => row);
  return { heads, readyHeads, left, right, ready, rest, changes, invalid, errors };
}

async function run() {
  const win = new BrowserWindow({ show: false, width: 1128, height: 564, useContentSize: true,
    webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true,
      contextIsolation: true, nodeIntegration: false } });
  try {
    const contents = win.webContents;
    contents.on('paint', () => {});
    contents.setFrameRate(60);
    // Limit the fixture to local files and avoid personal motion preferences.
    contents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] },
      (_details, done) => done({ cancel: true }));
    await win.loadFile(fixture);
    contents.debugger.attach();
    const setMotion = value => contents.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value }],
    });
    const ids = JSON.stringify(Object.keys(dimensions));
    await setMotion('reduce');
    await contents.executeJavaScript(`(${exerciseReducedMotion.toString()})(${ids})`);
    await setMotion('no-preference');
    const result = await contents.executeJavaScript(`(${exercise.toString()})(${ids})`);
    assert.deepEqual(result.map(row => [row.id, row.width, row.height]),
      Object.entries(dimensions).map(([id, size]) => [id, ...size]));
    const saveFrames = process.argv.includes('--screenshots');
    let frame;
    if (saveFrames) contents.on('paint', (_event, _rect, image) => { frame = image; });
    contents.on('console-message', e => {
      const name = e.message.match(/^capture-companion-([a-z-]+)$/)?.[1];
      if (saveFrames && name && frame) fs.writeFileSync(path.join(profile, name + '.png'), frame.toPNG());
    });
    const gestures = await contents.executeJavaScript(`(${exerciseGestures.toString()})(${ids}, ${saveFrames})`);
    assert.deepEqual(gestures.errors, []);
    assert.deepEqual(gestures.invalid, []);
    for (const [i, { id, group }] of result.entries()) {
      for (const mode of ['heads', 'readyHeads']) {
        const [upperLeft, lowerRight] = gestures[mode][i];
        assert.ok(upperLeft.every(angle => angle < -0.1) && lowerRight.every(angle => angle > 0.1),
          id + ' ' + mode + ' tracking ' + JSON.stringify({ upperLeft, lowerRight }));
        if (mode === 'readyHeads') {
          assert.ok(lowerRight[1] - upperLeft[1] > .65 && lowerRight[0] - upperLeft[0] > .38,
            id + ' ready neck rotation range ' + JSON.stringify({ upperLeft, lowerRight }));
        }
      }
      const left = gestures.left[i], right = gestures.right[i];
      assert.ok(left.irises && right.irises, 'visible eyes ' + id);
      assert.ok(right.irisX > left.irisX + 1, 'eye tracking ' + JSON.stringify({ id, left, right }));
      const human = group === 'assistant';
      const seated = gestures.rest[i].cy - gestures.ready[i].cy;
      assert.ok(seated > (human ? 10 : 1), id + ' seated displacement ' + seated);
      for (const [transition, fractions] of Object.entries(gestures.changes)) {
        const threshold = transition === 'restToSleep' ? 0.03 : 0.10;
        assert.ok(fractions[i] > threshold, id + ' ' + transition + ' changed ' + fractions[i]);
      }
    }
    console.log(JSON.stringify({ ok: true, isolated: true, electron: process.versions.electron,
      result, gestures, screenshots: saveFrames ? profile : undefined }));
  } finally {
    win.destroy();
  }
}

app.whenReady().then(run).then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
