'use strict';

function installFaceCanvas(t) {
  // The real geometry and animation code run on Node. Only rasterization needs
  // a stub here. The offscreen Electron test verifies actual iris pixels.
  function canvas() {
    const gradient = () => ({ addColorStop() {} });
    const ctx = { createLinearGradient: gradient, createRadialGradient: gradient };
    for (const key of ['drawImage', 'beginPath', 'bezierCurveTo', 'clip', 'ellipse', 'fill', 'fillRect', 'lineTo',
      'moveTo', 'quadraticCurveTo', 'restore', 'rotate', 'save', 'scale', 'stroke', 'translate']) ctx[key] = () => {};
    ctx.canvas = { getContext: () => ctx };
    return ctx.canvas;
  }
  const globals = { document: { createElement: canvas }, Path2D: class { bezierCurveTo() {} } };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
}

module.exports = { installFaceCanvas };
