'use strict';
// Called only for a path selected by the host's native file dialog.
const fs = require('node:fs'), path = require('node:path'), resources = require('./plugin-resources');
const { MAX_PACKAGE_BYTES } = require('./plugin-package-limits.cjs');
function read(file, profile) {
  const root = path.dirname(file);
  resources.assertNoLinks(root, file);
  const stat = fs.statSync(file);
  const archive = /\.(zip|soduwork-plugin)$/i.test(file);
  if (archive && stat.isFile() && stat.size > MAX_PACKAGE_BYTES && stat.size <= require('../core/plugin-shared-media.cjs').MAX_BYTES)
    return require('./personal-media-archive.cjs').read(file, profile);
  if (!stat.isFile() || stat.size > MAX_PACKAGE_BYTES) throw Error('插件文件过大，请精简资源后重试');
  const bytes = fs.readFileSync(file);
  if (bytes.length > MAX_PACKAGE_BYTES) throw Error('插件文件超过10MB');
  if (path.extname(file).toLowerCase() === '.json') {
    const draft = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw Error('插件草稿不是有效的JSON对象');
    if (draft.sharedMedia) require('./personal-plugin-shared-media.cjs').collect(draft, root, root, profile);
    return { kind: 'draft', name: path.basename(file), body: resources.collect(draft, file, root) };
  }
  if (!/\.(zip|soduwork-plugin)$/i.test(file)) throw Error('请选择JSON草稿或插件压缩包');
  if (require('./plugin-package-reader.cjs').hasSharedMedia(bytes))
    return require('./personal-media-archive.cjs').read(file, profile);
  return { kind: 'archive', name: path.basename(file), content: bytes.toString('base64') };
}
module.exports = { read };
