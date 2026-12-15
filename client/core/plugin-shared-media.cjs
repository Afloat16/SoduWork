'use strict';

const MAX_BYTES = 512 * 1024 * 1024;
const MIME = Object.freeze({
  avif: 'image/avif', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', png: 'image/png',
  webp: 'image/webp', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4',
  mp4: 'video/mp4', webm: 'video/webm',
});
function contentType(name) {
  const extension = name.split('.').at(-1).toLowerCase();
  return Object.hasOwn(MIME, extension) ? MIME[extension] : undefined;
}
function normalize(raw) {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 300)
    throw Error('共享媒体清单无效');
  let bytes = 0;
  const seen = new Set();
  return Object.fromEntries(Object.entries(raw).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([name, row]) => {
    const parts = name.split('/');
    if (parts.shift() !== 'shared-media' || !parts.length || name.length > 240 ||
        name !== name.normalize('NFC') || !contentType(name) ||
        parts.some(part => !part || part.startsWith('.') || /[. ]$|[\\:#%?<>"|*\x00-\x1f\x7f]/.test(part) ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) ||
        seen.has(name.toLowerCase())) throw Error('共享媒体路径或类型无效');
    seen.add(name.toLowerCase());
    if (!row || typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256) ||
        !Number.isSafeInteger(row.size) || row.size < 0 || (bytes += row.size) > MAX_BYTES)
      throw Error('共享媒体清单的摘要、大小或总容量无效');
    return [name, { sha256: row.sha256, size: row.size }];
  }));
}
module.exports = { MAX_BYTES, MIME, contentType, normalize };
