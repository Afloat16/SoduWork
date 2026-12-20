'use strict';

const fs = require('node:fs');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { Worker, parentPort, workerData } = require('node:worker_threads');
const MAX_BYTES = 32 * 1024 * 1024;
const maxPixels = 32_000_000;
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');

function complete(bytes, type) {
  if (type === 'image/png') return bytes.length >= 45 && bytes.readUInt32BE(8) === 13 &&
    bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.subarray(-12).equals(pngEnd);
  if (type === 'image/jpeg') return bytes.length > 4 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9;
  if (type === 'image/gif') return bytes.length >= 14 && bytes[bytes.length - 1] === 0x3b &&
    require('../conversation/screenshot-evidence').raster(bytes.subarray(0, 10), '.gif');
  return type === 'image/webp' && bytes.length >= 22 && bytes.readUInt32LE(4) === bytes.length - 8;
}

async function decode({ bytes, sdkEntry, type }) {
  const fromSdk = createRequire(sdkEntry);
  if (type === 'image/svg+xml') {
    // Detect the BOM before checking declarations or parsing the drawing.
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' :
      bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    let xml;
    try { xml = new TextDecoder(encoding, { fatal: true }).decode(bytes); }
    catch { return false; }
    // The parser does not fetch external DTDs. A drawing needs no entity declarations.
    if (/<!ENTITY|<!DOCTYPE[^>]*\[/i.test(xml)) return false;
    let malformed = false;
    const report = () => { malformed = true; };
    const document = new (fromSdk('@xmldom/xmldom').DOMParser)({
      errorHandler: { warning: report, error: report, fatalError: report },
    }).parseFromString(xml, 'image/svg+xml');
    const root = document.documentElement;
    if (malformed || root?.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') return false;
    const shapes = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polygon', 'polyline', 'text', 'foreignObject']);
    return Array.from(root.getElementsByTagNameNS(root.namespaceURI, '*')).some(node => {
      if (shapes.has(node.localName)) return true;
      const href = node.getAttribute('href') || node.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      return node.localName === 'use' && href?.startsWith('#') ||
        node.localName === 'image' && /^data:image\//i.test(href);
    });
  }
  // Use the same bundled decoders as the Pi SDK. Check the advertised size
  // before allocating decoded pixels, and keep decoding off the desktop loop.
  const { getImageDimensions } = await import(pathToFileURL(fromSdk.resolve('@earendil-works/pi-tui')).href);
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header = type === 'image/jpeg' ? raw : raw.subarray(0, 32);
  const size = getImageDimensions(header.toString('base64'), type);
  if (!size || size.widthPx <= 0 || size.heightPx <= 0 || size.widthPx * size.heightPx > maxPixels) return false;
  const image = fromSdk('@silvia-odwyer/photon-node').PhotonImage.new_from_byteslice(bytes);
  try { return image.get_width() === size.widthPx && image.get_height() === size.heightPx; }
  finally { image.free(); }
}

if (workerData?.kind === 'validate-local-image') {
  decode(workerData).then(ok => parentPort.postMessage(ok), () => parentPort.postMessage(false));
}

async function validate(bytes, signal, expectedType) {
  signal.throwIfAborted();
  if (!bytes.length || bytes.length > MAX_BYTES) throw Error('Invalid local image size');
  const media = require('./media-artifacts');
  const type = expectedType === 'image/svg+xml' || expectedType === 'image/gif' ? expectedType :
    ['image/png', 'image/jpeg', 'image/webp'].find(mime => media._videoSignature(bytes.subarray(0, 16), mime));
  if (expectedType && type !== expectedType || type !== 'image/svg+xml' && !complete(bytes, type))
    throw Error('Invalid or incomplete local image');
  const resources = require('../agent-runtime/process-context').current()?.resourcesPath || process.resourcesPath;
  const sdkEntry = require('./session-helpers').entryCandidates({ isPackaged: Boolean(resources) }).find(fs.existsSync);
  if (!sdkEntry) throw Error('Image decoder is unavailable');
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const worker = new Worker(__filename, { workerData: { kind: 'validate-local-image', sdkEntry, type, bytes } });
  try {
    await new Promise((resolve, reject) => {
      const abort = () => reject(lifetime.reason);
      const settle = (ok) => {
        lifetime.removeEventListener('abort', abort);
        if (ok) resolve(); else reject(Error('Invalid local image pixels'));
      };
      lifetime.addEventListener('abort', abort, { once: true });
      worker.once('message', result => settle(result === true));
      worker.once('error', () => settle(false));
      worker.once('exit', () => settle(false));
      if (lifetime.aborted) abort();
    });
    return type;
  } finally { await worker.terminate(); }
}

module.exports = { validate, MAX_BYTES };
