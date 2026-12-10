/* Parse presentation data without loading media or granting access to local files. */
(function (global) {
  'use strict';
  function url(value) {
    if (typeof value !== 'string' || value.length > 16384 || !/^https?:\/\//i.test(value) ||
        /[\\\u0000-\u001f\u007f]/.test(value)) return '';
    try {
      const parsed = new URL(value);
      return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password ? parsed.href : '';
    } catch (_) { return ''; }
  }
  function localPath(value, explicit) {
    const drive = explicit && /^[a-z]:[\\/]/i.test(value);
    if (value.startsWith('\\')) return '';
    const path = value.replace(/\\/g, '/').replace(/^\.\//, '');
    const segments = drive ? path.slice(3) : explicit && path.startsWith('/') ? path.slice(1) : path;
    return /[:?\u0000-\u001f\u007f]/.test(segments) || segments.split('/').some(part =>
      !part || part === '.' || part === '..') ? '' : path;
  }
  function normalize(value, resolve) {
    if (!value || !['image', 'gallery', 'video'].includes(value.type) || !Array.isArray(value.items) ||
        Object.keys(value).some(key => key !== 'type' && key !== 'items') ||
        !value.items.length || value.items.length > 100 || value.type === 'video' && value.items.length !== 1) return null;
    const items = [];
    for (const item of value.items) {
      if (typeof item?.url !== 'string' || !item.url.trim() || item.url.length > 16384 ||
          item.title !== undefined && typeof item.title !== 'string' ||
          Object.keys(item).some(key => key !== 'url' && key !== 'title' &&
            !(key === 'muted' && value.type === 'video' && typeof item.muted === 'boolean'))) return null;
      const address = resolve(item.url);
      if (!address) return null;
      items.push({ url: address, title: (item.title || '').slice(0, 240) });
    }
    return { type: value.type === 'image' && items.length > 1 ? 'gallery' : value.type, items };
  }
  function spec(value) { return normalize(value, url); }
  function parse(text) {
    const source = String(text || '').trim();
    if (!source.startsWith('{')) return null;
    try { return JSON.parse(source); } catch (_) { /* One extra quote-escape layer is a model formatting error. */ }
    if (!/^\{\s*\\"/.test(source)) return null;
    try { return JSON.parse(source.replace(/\\"/g, '"')); } catch (_) { return null; }
  }
  function declaration(text) { return spec(parse(text)); }
  function localDeclaration(text, explicit) {
    if (!text || text.length > 16384) return null;
    const data = normalize(parse(text), value => localPath(value, explicit));
    return data && { type: data.type, paths: data.items.map(item => item.url) };
  }
  const api = { url, spec, declaration, localDeclaration };
  global.SoduWorkMediaDeclaration = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
