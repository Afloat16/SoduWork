'use strict';

// Uses the desktop client's existing Electron dependency; no model or network.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const scriptIndex = process.argv.findIndex(arg => path.resolve(arg) === __filename);
const args = process.argv.slice(scriptIndex + 1);
if (args.some(arg => !['--check', '--mobile', '--desktop'].includes(arg)) ||
    (args.includes('--mobile') && args.includes('--desktop'))) {
  throw new Error('Usage: node tools/generate-product-icons.cjs [--check] [--mobile | --desktop]');
}

if (!process.versions.electron) {
  const electron = require(require.resolve('electron', { paths: [path.join(root, 'client')] }));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  if (process.platform === 'linux') env.GSETTINGS_BACKEND = 'memory';
  const flags = process.platform === 'linux' ? ['--no-sandbox', '--ozone-platform=headless'] : [];
  const result = spawnSync(electron, [...flags, __filename, ...args], { env, stdio: 'inherit', timeout: 60000 });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

const { app, nativeImage } = require('electron');
// These are the published masters. Keep a separate input for artwork with
// rounded transparent corners and for the full-bleed iOS/maskable artwork.
const sources = {
  desktop: ['tools/product-icons/desktop.png', 1024],
  hub: ['tools/product-icons/hub.png', 256],
  tile: ['tools/product-icons/mobile-rounded.png', 512],
  opaque: ['tools/product-icons/mobile-opaque.png', 1024],
};
const checking = args.includes('--check');
const mobileOnly = args.includes('--mobile');
const mobilePresent = fs.existsSync(path.join(root, 'mobile', 'pubspec.yaml'));
if (mobileOnly && !mobilePresent) throw new Error('The mobile icon target requires the mobile source tree.');
const targets = new Map();
const add = (file, size, artwork = 'tile') => targets.set(file, { file, size, artwork });
const iconSizes = [16, 24, 32, 48, 64, 128, 256];

if (!mobileOnly) {
  add('client/icon.png', 1024, 'desktop');
  for (const size of [...iconSizes, 512]) add(`client/build/icons/${size}x${size}.png`, size, 'desktop');
  add('hub-frontend/public/soduwork.png', 256, 'hub');
}
if (mobilePresent && !args.includes('--desktop')) {
  add('mobile/assets/brand/soduwork.png', 256);
  add('mobile/web/favicon.png', 32);
  for (const size of [192, 512]) {
    add(`mobile/web/icons/Icon-${size}.png`, size);
    add(`mobile/web/icons/Icon-maskable-${size}.png`, size, 'opaque');
  }
  for (const [density, size] of Object.entries({ mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 })) {
    add(`mobile/android/app/src/main/res/mipmap-${density}/ic_launcher.png`, size);
  }
  const appIcons = 'mobile/ios/Runner/Assets.xcassets/AppIcon.appiconset';
  const catalog = JSON.parse(fs.readFileSync(path.join(root, appIcons, 'Contents.json'), 'utf8'));
  for (const image of catalog.images) {
    const size = Number(image.size.split('x')[0]) * Number(image.scale.slice(0, -1));
    add(`${appIcons}/${image.filename}`, size, 'opaque');
  }
}

function ico(frames) {
  const header = Buffer.alloc(6 + frames.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  let offset = header.length;
  frames.forEach(({ size, png }, index) => {
    const entry = 6 + index * 16;
    header[entry] = header[entry + 1] = size === 256 ? 0 : size;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...frames.map(frame => frame.png)]);
}

function samePixels(actual, expected) {
  const image = nativeImage.createFromBuffer(actual);
  return !image.isEmpty() && JSON.stringify(image.getSize()) === JSON.stringify(expected.getSize()) &&
    image.toBitmap().equals(expected.toBitmap());
}

function main() {
  const masters = new Map(), sizes = new Map();
  function resized(size, artwork) {
    const key = artwork + ':' + size;
    if (!sizes.has(key)) {
      const [file, masterSize] = sources[artwork];
      if (!masters.has(artwork)) {
        const png = fs.readFileSync(path.join(root, file));
        const image = nativeImage.createFromBuffer(png);
        if (image.isEmpty() || image.getSize().width !== masterSize || image.getSize().height !== masterSize) {
          throw new Error(`Expected a ${masterSize} × ${masterSize} PNG at ${file}`);
        }
        masters.set(artwork, { image, png });
      }
      const master = masters.get(artwork);
      if (size === masterSize) sizes.set(key, master);
      else {
        const image = master.image.resize({ width: size, height: size, quality: 'best' });
        sizes.set(key, { image, png: image.toPNG() });
      }
    }
    return sizes.get(key);
  }
  const errors = [];
  for (const { file, size, artwork } of targets.values()) {
    const output = path.join(root, file);
    const expected = resized(size, artwork);
    if (fs.existsSync(output) && samePixels(fs.readFileSync(output), expected.image)) continue;
    if (checking) errors.push(file);
    else {
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, expected.png);
    }
  }
  if (!mobileOnly) {
    const frames = iconSizes.map(size => ({ size, png: resized(size, 'desktop').png }));
    const file = 'client/icon.ico';
    const output = path.join(root, file);
    if (checking) {
      const actual = fs.existsSync(output) ? fs.readFileSync(output) : Buffer.alloc(0);
      const valid = actual.length >= 6 + frames.length * 16 && actual.readUInt16LE(0) === 0 &&
        actual.readUInt16LE(2) === 1 && actual.readUInt16LE(4) === frames.length;
      if (!valid || frames.some(({ size }, index) => {
        const entry = 6 + index * 16;
        const length = actual.readUInt32LE(entry + 8), offset = actual.readUInt32LE(entry + 12);
        return (actual[entry] || 256) !== size || (actual[entry + 1] || 256) !== size ||
          offset + length > actual.length || !samePixels(actual.subarray(offset, offset + length), resized(size, 'desktop').image);
      })) errors.push(file);
    } else fs.writeFileSync(output, ico(frames));
  }
  if (errors.length) throw new Error('Icons differ from the approved source: ' + errors.join(', '));
  console.log(JSON.stringify({ ok: true, mode: checking ? 'check' : 'generate', icons: targets.size + (mobileOnly ? 0 : 1) }));
}

try { main(); app.exit(0); }
catch (error) { console.error(error); app.exit(1); }
