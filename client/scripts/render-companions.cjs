'use strict';

// Run with the client's Electron binary. FFmpeg with libwebp_anim is required
// only when rebuilding artwork. No network or live profile is used.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');
const profile = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'soduwork-picker-'));
const base = path.resolve(__dirname, '..');
app.setPath('userData', profile);

async function render(id, fps) {
  const url = new URL('components/companion-3d/', document.baseURI);
  const { createStage, loadModel, disposeScene } = await import(new URL('scene.mjs', url));
  const { WebGLRenderer } = await import(new URL('vendor/three.module.min.mjs', url));
  const { Model, aspect } = await loadModel(id);
  const { width, height } = CompanionRegistry.get(id);
  const renderer = new WebGLRenderer({ alpha: true, antialias: true });
  const { scene, camera, fit } = createStage(aspect);
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  canvas.width = width * 3 * 5;
  canvas.height = height * 3;
  renderer.setSize(width * 3, height * 3, false);
  fit(width, height);
  renderer.setClearColor(0, 0);
  const images = {};
  function character() {
    const actor = new Model();
    scene.add(actor.object3D);
    actor.blinkIn = 10;
    return actor;
  }
  const poses = [{ sit: 1 }, { state: 'listening' }, { state: 'thinking' }, { wave: 1 }, { sit: 1, sleep: 1 }];
  const actor = character();
  for (const [i, pose] of poses.entries()) {
    for (let tick = 0; tick < 45; ++tick) actor.update(1 / 30, pose);
    renderer.render(scene, camera);
    ctx.drawImage(renderer.domElement, width * 3 * i, 0);
    if (i === 1) images.portrait = renderer.domElement.toDataURL();
  }
  images.poses = canvas.toDataURL();
  scene.remove(actor.object3D);
  disposeScene(actor.object3D);

  // Replay the actual joints, hands and props. Different greetings prevent
  // every card in the row waving at exactly the same moment.
  const live = character();
  renderer.setSize(width * 1.5, height * 1.5, false);
  const count = fps * 3;
  const offset = CompanionRegistry.list().findIndex(item => item.id === id) * 11;
  const office = ['office-hamster', 'soduwork-signature', 'red-panda', 'basketball-chick', 'silver-boy'].includes(id);
  // End the clip at the same dribble phase as it started. Otherwise the
  // 3-second card loop would cut across the middle of the next bounce.
  const dribbling = id === 'basketball-chick';
  const dt = dribbling ? 4 * .69 / count : 1 / fps;
  const frames = [];
  for (let n = -fps; n < count; n++) {
    const t = n / fps;
    const phase = t * Math.PI * 2 / 3;
    const hand = Math.max(0, Math.sin(phase));
    if (dribbling && n === 0) live.phase = 0;
    live.update(dt, {
      state: office ? 'thinking' : 'listening', lookX: Math.sin(phase) * .48,
      lookY: Math.cos(phase) * .22, wave: office ? 0 : hand,
      cheer: id === 'yaochuan' ? hand : 0,
    });
    if (n < 0) continue;
    renderer.render(scene, camera);
    frames[(n + offset) % count] = renderer.domElement.toDataURL();
  }
  disposeScene(scene);
  renderer.dispose();
  renderer.forceContextLoss();
  return { images, frames };
}

function encode(input, output) {
  const result = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', ...input, '-pix_fmt', 'yuva420p', '-q:v', '88', output],
    { cwd: profile, windowsHide: true, stdio: 'inherit' });
  if (result.error || result.status !== 0) throw result.error || new Error('Failed to encode ' + output);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, offscreen: true, backgroundThrottling: false } });
  const wc = win.webContents;
  wc.on('paint', () => {});
  wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, done) => done({ cancel: true }));
  const fixture = path.join(profile, 'stage.html');
  fs.writeFileSync(fixture, '<!doctype html><base href="' + pathToFileURL(base + path.sep).href +
    '"><script src="components/pet/companion-registry.js"></script>');
  await win.loadFile(fixture);
  const ids = await wc.executeJavaScript('CompanionRegistry.list().filter(x=>x.renderer==="three").map(x=>x.id)');
  const write = (name, data) => fs.writeFileSync(path.join(profile, name), Buffer.from(data.split(',')[1], 'base64'));
  const fps = 24;
  for (const id of ids) {
    if (process.argv.length > 2 && !process.argv.slice(2).includes(id)) continue;
    const { images, frames } = await wc.executeJavaScript('(' + render.toString() + ')(' + JSON.stringify(id) + ',' + fps + ')');
    write('portrait.png', images.portrait);
    write('poses.png', images.poses);
    for (const [i, image] of frames.entries()) write('frame-' + i + '.png', image);
    encode(['-i', 'poses.png', '-c:v', 'libwebp'], 'poses.webp');
    encode(['-framerate', String(fps), '-i', 'frame-%d.png', '-frames:v', String(frames.length),
      '-c:v', 'libwebp_anim', '-loop', '0'], 'clip.webp');
    const dest = path.join(base, 'assets/pet-skins/companions', id);
    fs.copyFileSync(path.join(profile, 'portrait.png'), dest + '.png');
    fs.copyFileSync(path.join(profile, 'poses.webp'), dest + '-poses.webp');
    fs.copyFileSync(path.join(profile, 'clip.webp'), dest + '.webp');
    console.log(id, frames.length, fs.statSync(dest + '.webp').size);
  }
  win.destroy();
}).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
