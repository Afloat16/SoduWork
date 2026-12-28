'use strict';

// Small integer drawing surface for authoring the bundled sprites offline.
// Each frame clips independently, so a tip never bleeds into its neighbor.
const { deflateSync, crc32 } = require('node:zlib');

function surface(width, height) {
  const data = Buffer.alloc(width * height * 4);
  const palette = new Map();
  function dot(x, y, color) {
    x = Math.round(x);
    y = Math.round(y);
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    if (!palette.has(color)) {
      if (!/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(color)) throw Error('Unsupported sprite color: ' + color);
      palette.set(color, parseInt(color.slice(1) + (color.length === 7 ? 'ff' : ''), 16));
    }
    data.writeUInt32BE(palette.get(color), 4 * (y * width + x));
  }
  function rect(x, y, w, h, color) {
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) dot(x + i, y + j, color);
  }
  function line(x, y, endX, endY, color) {
    const steps = Math.max(1, Math.abs(endX - x), Math.abs(endY - y));
    for (let n = 0; n <= steps; n++) dot(x + (endX - x) * n / steps, y + (endY - y) * n / steps, color);
  }
  function poly(points, color) {
    const ys = points.map(([_, y]) => y);
    for (let y = Math.min(...ys); y <= Math.max(...ys); y++) {
      const edges = [];
      points.forEach(([ax, ay], i) => {
        const [bx, by] = points[(i + 1) % points.length];
        if ((ay > y) !== (by > y)) edges.push(ax + (y - ay) * (bx - ax) / (by - ay));
      });
      edges.sort((a, b) => a - b);
      for (let i = 0; i < edges.length; i += 2) line(Math.round(edges[i]), y, Math.round(edges[i + 1]), y, color);
    }
    points.forEach(([x, y], i) => line(x, y, ...points[(i + 1) % points.length], color));
  }
  function oval(cx, cy, rx, ry, color) {
    for (let j = -ry; j <= ry; j++) {
      const w = Math.round(rx * Math.sqrt(1 - (j / (ry + 0.25)) ** 2));
      rect(cx - w, cy + j, w * 2 + 1, 1, color);
    }
  }
  function sprite(x, y, rows, colors) {
    rows.forEach((row, j) => {
      for (let i = 0; i < row.length; i++) if (colors[row[i]]) dot(x + i, y + j, colors[row[i]]);
    });
  }
  function star(x, y, color) {
    rect(x - 1, y, 3, 1, color);
    rect(x, y - 1, 1, 3, color);
  }
  function paste(frame, x, y, zoom = 1) {
    for (let j = 0; j < frame.height * zoom; j++) {
      for (let i = 0; i < frame.width * zoom; i++) {
        const offset = (Math.floor(j / zoom) * frame.width + Math.floor(i / zoom)) * 4;
        const rgba = frame.data.readUInt32BE(offset);
        if (rgba) data.writeUInt32BE(rgba, ((y + j) * width + x + i) * 4);
      }
    }
  }
  function png() {
    function chunk(type, value) {
      const bytes = Buffer.alloc(value.length + 12);
      bytes.writeUInt32BE(value.length, 0);
      bytes.write(type, 4, 4, 'ascii');
      value.copy(bytes, 8);
      bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
      return bytes;
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 6;
    const stride = width * 4;
    const rows = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y++) data.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
    return Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
      chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))
    ]);
  }
  return { width, height, data, dot, rect, line, poly, oval, sprite, star, paste, png };
}
module.exports = { surface };
