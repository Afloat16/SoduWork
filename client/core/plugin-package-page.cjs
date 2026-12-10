'use strict';
const crypto = require('node:crypto');
function entry(value) {
  if (typeof value !== 'string' || value.length > 240 || !/^ui\/(?:[A-Za-z0-9_\-]+\/)*[A-Za-z0-9_\-.]+\.html?$/i.test(value) ||
      value.split('/').some(part => part === '.' || part === '..' || part.startsWith('.'))) {
    throw Error('包内页面入口必须是 ui 目录下的 HTML 相对路径');
  }
  return value;
}
function origin(pluginId) {
  return 'https://' + crypto.createHash('sha256').update(String(pluginId)).digest('hex').slice(0, 32) + '.soduwork-app.invalid';
}
// Keep this wire format in sync with the Hub's package UI contract. Requiring
// the final, literal URL lets the host match a request without expanding a
// package's network permission to every path on a CDN.
function mediaUrls(value) {
  if (value === undefined) return {};
  if (!Array.isArray(value) || value.length > 300) throw Error('包内页面最多声明 300 个公共媒体地址');
  const urls = new Set();
  const invalid = () => Error('媒体资源须使用不带凭据的完整公共 HTTPS 地址');
  const secretKey = /^(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|authorization|credential|signature|sig|x-amz-.+|x-goog-(?:credential|signature))$/i;
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.length > 2048 || !/^https:\/\/[!-~]+$/.test(raw) ||
        /[#\\'"<>\x60]/.test(raw)) throw invalid();
    let url;
    try { url = new URL(raw); } catch { throw invalid(); }
    const labels = url.hostname.split('.');
    if ([...url.searchParams.keys()].some(key => secretKey.test(key)) || url.href !== raw || url.username || url.password || url.port ||
        labels.length < 2 || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
        !/^[a-z][a-z0-9-]*$/.test(labels.at(-1)) || /\.(?:invalid|localhost|local|internal|test|onion)$/.test(url.hostname)) throw invalid();
    urls.add(raw);
  }
  return urls.size ? { mediaUrls: [...urls] } : {};
}

function validate(ui, resources) {
  for (const row of ui?.contributions || []) {
    if (row.source?.type !== 'package') continue;
    const file = entry(row.source.entry);
    mediaUrls(row.source.mediaUrls);
    if (!(resources || []).some(resource => resource.path === file && resource.kind === 'ui'))
      throw Error('包内页面入口未包含在 ui 资源中：' + file);
  }
}
module.exports = { entry, origin, validate, mediaUrls };
