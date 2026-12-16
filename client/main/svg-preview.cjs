'use strict';

// Keep original vector files for references and downloads. Only pixels leave the
// decoder. In particular, never navigate a preview window to an SVG document.
const MAX_BYTES = 20 * 1024 * 1024;
const FAILURE = '这份附件不支持直接打开，请检查 SVG 内容或下载后查看';

// Runs in an isolated Chromium renderer with no Node, preload or network.
// Use SVG image mode (including system fonts, gradients and local references)
// and draw the first frame into a bounded, transparent canvas.
async function rasterize(encoded, limit) {
  const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
  const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le' :
    bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8';
  let xml = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  if (/<!ENTITY|<!DOCTYPE[^>]*\[|<\?xml-stylesheet/i.test(xml)) return '';
  const parser = new DOMParser();
  const ns = 'http://www.w3.org/2000/svg';
  let root = parser.parseFromString(xml, 'image/svg+xml').documentElement;
  // Some generators emit an HTML-style fragment without the XML namespace.
  if (root?.nodeName === 'svg' && !root.namespaceURI && !root.hasAttribute('xmlns')) {
    root.setAttribute('xmlns', ns);
    xml = new XMLSerializer().serializeToString(root);
    root = parser.parseFromString(xml, 'image/svg+xml').documentElement;
  }
  if (root?.localName !== 'svg' || root.namespaceURI !== ns ||
      root.getElementsByTagNameNS('*', 'parsererror').length ||
      root.getElementsByTagNameNS('*', 'script').length) return '';
  const image = new Image();
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(root)], { type: 'image/svg+xml' }));
  try {
    image.src = url;
    await image.decode();
    let w = image.naturalWidth, h = image.naturalHeight;
    const box = root.viewBox.baseVal;
    if (!root.hasAttribute('width') && !root.hasAttribute('height') && box.width > 0 && box.height > 0) {
      const scale = Math.max(1, 1024 / Math.max(box.width, box.height));
      w = box.width * scale;
      h = box.height * scale;
    }
    if (!(w > 0 && h > 0 && Number.isFinite(w * h))) return '';
    const scale = Math.min(1, limit / Math.max(w, h), Math.sqrt(8000000 / (w * h)));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png').split(',')[1];
  } finally { URL.revokeObjectURL(url); }
}

const page = 'data:text/html;charset=utf-8,' + encodeURIComponent(
  '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src blob:; base-uri \'none\'">');
const queue = [];
let active = 0;

async function renderSvg(bytes, maxSide = 4096) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw Error(FAILURE);
  if (bytes.length > MAX_BYTES) throw Error('图片超过 20 MB，请下载后查看');
  if (!process.versions.electron) throw Error(FAILURE);
  if (queue.length >= 32) throw Error('附件预览繁忙，请稍后重试');
  if (active >= 2) await new Promise(resolve => queue.push(resolve));
  else active++;
  let view, timer;
  try {
    const { WebContentsView } = require('electron');
    view = new WebContentsView({ webPreferences: {
      partition: 'soduwork-svg-decoder', sandbox: true, contextIsolation: true,
      nodeIntegration: false, webSecurity: true, backgroundThrottling: false,
    } });
    const wc = view.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', event => event.preventDefault());
    wc.session.setPermissionRequestHandler((_wc, _name, callback) => callback(false));
    wc.session.setPermissionCheckHandler(() => false);
    const decode = async () => {
      await wc.loadURL(page);
      // Only a fixed function, base64 and a numeric bound cross the world boundary.
      const limit = Number.isInteger(maxSide) ? Math.max(1, Math.min(maxSide, 4096)) : 4096;
      const code = '(' + rasterize.toString() + ')("' + bytes.toString('base64') + '",' + limit + ')';
      return wc.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
    };
    const data = await Promise.race([decode(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(FAILURE)), 15000);
    })]);
    if (typeof data !== 'string' || !data.startsWith('iVBORw0KGgo') ||
        Buffer.byteLength(data, 'base64') > MAX_BYTES) throw Error(FAILURE);
    const sourceSha256 = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
    return { mimeType: 'image/png', data, sourceSha256 };
  } catch { throw Error(FAILURE); }
  finally {
    clearTimeout(timer);
    if (view && !view.webContents.isDestroyed()) view.webContents.close();
    if (queue.length) queue.shift()();
    else active--;
  }
}

module.exports = { renderSvg };
