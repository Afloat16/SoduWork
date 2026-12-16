/*
 * Stage conversation attachments in session-owned storage and expose them through agent context.
 * Normalize trusted file-picker paths and clipboard bytes with shared limits and safe
 * names.
 */
'use strict';

const fs = require('fs/promises');
const path = require('path');
const os = require('node:os');
const secretFile = require('../../core/connector-secret-file');
const { isSvgAttachment } = require('../conversation/svg-source.cjs');

const MAX_FILES = 20;
const MAX_BYTES = 256 * 1024 * 1024;
const IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_TYPES = Object.freeze({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml',
});
const IMAGE_ANALYSIS_TYPES = Object.freeze({
  ...IMAGE_TYPES,
  '.avif': 'image/avif', '.bmp': 'image/bmp',
  '.tif': 'image/tiff', '.tiff': 'image/tiff', '.heic': 'image/heic',
  '.heif': 'image/heif', '.ico': 'image/x-icon', '.jxl': 'image/jxl',
  '.jp2': 'image/jp2', '.j2k': 'image/jp2', '.raw': 'image/x-raw',
  '.cr2': 'image/x-canon-cr2', '.nef': 'image/x-nikon-nef',
  '.arw': 'image/x-sony-arw', '.dng': 'image/x-adobe-dng',
  '.psd': 'image/vnd.adobe.photoshop',
});

function analysisImageMime(file) {
  // The shared material reader supplies SVG as XML even on vision models.
  if (file?.kind === 'dir' || isSvgAttachment(file)) return '';
  const declared = String(file?.mimeType || file?.type || file?.contentType || '').toLowerCase().split(';')[0].trim()
    .replace(/^image\/(?:jpg|pjpeg)$/, 'image/jpeg');
  if (/^image\/[a-z0-9][a-z0-9.+-]*$/i.test(declared)) return declared;
  return IMAGE_ANALYSIS_TYPES[path.extname(file?.path || file?.name || '').toLowerCase()] || '';
}

function safeName(value) {
  const raw = path.basename(String(value || '附件')).replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').trim();
  return (raw || '附件').slice(0, 180);
}

/*
 * Electron's structured-clone transport normally preserves Uint8Array, but
 * older preload bridges and a few test/upgrade paths serialise it as either a
 * Buffer JSON envelope or a plain numeric object.  Treat those representations
 * as the same byte payload so non-Pi runtimes receive the attachment too.
 * Keep the conversion strict: arbitrary objects and oversized sparse payloads
 * must never become files silently.
 */
function bytesFromTransport(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (!value || typeof value !== 'object') return null;
  const array = value.type === 'Buffer' && Array.isArray(value.data) ? value.data :
    Array.isArray(value) ? value : null;
  if (array) {
    if (array.length > MAX_BYTES) return null;
    for (const byte of array) if (!Number.isInteger(byte) || byte < 0 || byte > 255) return null;
    return Buffer.from(array);
  }
  // JSON.stringify(new Uint8Array(...)) produces numeric keys rather than an
  // explicit data array.  Require a contiguous, bounded index set to avoid
  // accepting an accidental metadata object as file bytes.
  const keys = Object.keys(value);
  const numericKeys = keys.length && keys.every(key => /^\d+$/.test(key));
  const declaredLength = Number(value.length);
  const length = Number.isSafeInteger(declaredLength) && declaredLength >= 0
    ? declaredLength : (numericKeys ? keys.length : NaN);
  if (!Number.isSafeInteger(length) || length < 0 || length > MAX_BYTES || keys.length !== length) return null;
  for (let index = 0; index < length; index++) {
    const key = String(index);
    if (!Object.prototype.hasOwnProperty.call(value, key)) return null;
    const byte = value[key];
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) return null;
  }
  return Buffer.from(Array.from({ length }, (_, index) => value[index]));
}

function inside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

async function writeInput(dir, name, write) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let index = 0; index < 1000; index++) {
    const candidate = path.join(dir, index ? `${stem}-${index + 1}${ext}` : name);
    try { await write(candidate); return candidate; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  throw new Error('附件重名过多');
}

// A renamed template must not become a conversation input. Check a bounded
// prefix before staging, including for native picker paths and clipboard bytes.
async function hasCredentialFile(items) {
  if (!Array.isArray(items)) return false;
  for (const item of items.slice(0, MAX_FILES)) {
    if ([item?.name, item?.filename, item?.path].some(secretFile.named)) return true;
    const data = item?.data;
    if (data != null) {
      // Typed arrays may be hundreds of megabytes. Inspect their view without
      // duplicating the entire payload during both admission and staging.
      const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : data instanceof ArrayBuffer ? data : bytesFromTransport(data);
      if (secretFile.marked(bytes)) return true;
    }
    const source = String(item?.path || '').trim();
    if (!source) continue;
    let file;
    try {
      const actual = await fs.realpath(source);
      if (secretFile.named(actual)) return true;
      if (!(await fs.stat(actual)).isFile()) continue;
      file = await fs.open(actual, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
      const head = Buffer.alloc(1024);
      const { bytesRead } = await file.read(head, 0, head.length, 0);
      if (secretFile.marked(head.subarray(0, bytesRead))) return true;
    } catch { /* The existing attachment pipeline reports inaccessible files. */ }
    finally { await file?.close(); }
  }
  return false;
}

async function stage(cwd, rawItems, options) {
  const release = require('../work-preview-app-attachments.cjs').protect(rawItems);
  try {
    if (rawItems?.length && await hasCredentialFile(rawItems)) throw Error(secretFile.warning);
    const result = await stageFiles(cwd, rawItems, options);
    if (Array.isArray(rawItems) && rawItems.some(item => String(item?.sourceRef || '').startsWith('app-input:')) && result.files.length !== rawItems.length)
      throw Error('应用附件未完整复制，请重新选择后发送');
    // A transfer lease is transient, not durable provenance for future turns.
    result.files.forEach(file => { if (String(file.sourceRef || '').startsWith('app-input:')) delete file.sourceRef; });
    return result;
  } finally { await release(); }
}

async function stageFiles(cwd, rawItems, options) {
  const items = Array.isArray(rawItems) ? rawItems.slice(0, MAX_FILES) : [];
  const stagingDir = String((options && options.stagingDir) || '').trim();
  const warnings = [];
  const files = [];
  let bytes = 0;
  let inputDir = stagingDir;
  async function inputDirectory() {
    if (inputDir) {
      options?.verifyDirectory?.();
      await fs.mkdir(inputDir, { recursive: true, mode: 0o700 });
      options?.verifyDirectory?.();
    } else inputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-inputs-'));
    return inputDir;
  }
  if (Array.isArray(rawItems) && rawItems.length > MAX_FILES) warnings.push(`最多接收 ${MAX_FILES} 个附件，其余已忽略`);

  for (const item of items) {
    const source = String((item && item.path) || '').trim();
    const rawData = item && item.data;
    const data = bytesFromTransport(rawData);
    if (!source && !data) { warnings.push('有一个附件没有可用内容'); continue; }
    try {
      const svg = isSvgAttachment(item);
      const mimeType = svg ? 'image/svg+xml' : String(item.type || item.mimeType || item.contentType || '');
      const name = safeName(item.name || (data ? '粘贴附件' : source));
      // A pasted SVG may have only a MIME type. Give the private copy an
      // extension so a path-only preview can still choose the safe SVG decoder.
      const stagedName = svg && !/\.svg$/i.test(name) ? name.slice(0, 176) + '.svg' : name;
      if (data) {
        if (bytes + data.byteLength > MAX_BYTES) { warnings.push('附件总大小超过 256 MB，超出的文件已忽略'); break; }
        bytes += data.byteLength;
        const target = await writeInput(await inputDirectory(), stagedName,
          file => fs.writeFile(file, data, { flag: 'wx', mode: 0o600 }));
        files.push({ name: safeName(item.name || target), path: target,
          relative: inside(cwd, target) ? path.relative(cwd, target).replace(/\\/g, '/') : target,
          size: data.byteLength, mimeType,
          ...(item.attachmentId ? {attachmentId: String(item.attachmentId)} : {}),
          ...(item.role ? {role: String(item.role)} : {}),
          ...(item.sourceRef ? {sourceRef: String(item.sourceRef)} : {}),
          ...(item.evidenceMeta ? {evidenceMeta: item.evidenceMeta} : {}) });
        continue;
      }
      const stat = await fs.stat(source);
      if (stat.isDirectory()) {
        /*
         * Reference folders by path instead of copying potentially large trees; runtime file
         * access remains subject to session permissions.
         */
        files.push({ name: safeName(item.name || source), path: path.resolve(source),
          relative: inside(cwd, source) ? path.relative(cwd, source).replace(/\\/g, '/') : path.resolve(source),
          size: 0, kind: 'dir', mimeType: '' });
        continue;
      }
      if (!stat.isFile()) { warnings.push(`${safeName(item.name || source)} 不是文件`); continue; }
      if (bytes + stat.size > MAX_BYTES) { warnings.push('附件总大小超过 256 MB，超出的文件已忽略'); break; }
      bytes += stat.size;
      /*
       * Every uploaded file gets a session-owned copy, even when the picker
       * happened to select a file that already lives under cwd. The runtime
       * and its tools are allowed to edit their working inputs; pointing them
       * at the user's original path would let an ordinary conversation mutate
       * that file. Directories remain references because copying an entire tree
       * is unbounded and is handled by the explicit folder-input contract.
       */
      const target = await writeInput(await inputDirectory(), stagedName,
        file => fs.copyFile(source, file, fs.constants.COPYFILE_EXCL));
      files.push({
        name: safeName(item.name || target), path: target,
        relative: inside(cwd, target) ? path.relative(cwd, target).replace(/\\/g, '/') : target,
        size: stat.size,
        mimeType,
        ...(item.attachmentId ? {attachmentId: String(item.attachmentId)} : {}),
        ...(item.role ? {role: String(item.role)} : {}),
        ...(item.sourceRef ? {sourceRef: String(item.sourceRef)} : {}),
        ...(item.evidenceMeta ? {evidenceMeta: item.evidenceMeta} : {}),
      });
    } catch (error) {
      warnings.push(`${safeName((item && item.name) || source)} 无法读取`);
    }
  }
  return { files, warnings, bytes };
}

function prompt(files, { turnScoped = false } = {}) {
  if (!files || !files.length) return '';
  // Pi includes the accepted paths in each user turn. A rejected image can
  // be removed before retry, so do not pin its path in the system prompt.
  const useTurnPaths = turnScoped && files.some(analysisImageMime) && !files.some(file => file.attachmentId);
  const rows = files.map((file) => `- ${file.name}${file.kind === 'dir' ? '（文件夹）' : ''}` +
    (file.attachmentId ? `（附件 ID: ${file.attachmentId}）` : '') + `：${file.relative}`).join('\n');
  const hasDir = files.some((file) => file.kind === 'dir');
  return [
    ...(useTurnPaths ? ['以用户消息中实际提交的附件清单和路径为准。']
      : ['用户在开始本次会话时提供了以下输入附件，后面是可直接读取的路径：', rows]),
    '需要时直接读取这些路径。普通文件已复制为本轮上传输入的工作副本，只能读取；不要覆盖、重命名或删除输入文件。',
    '如需编辑、转换或生成结果，请在当前会话工作目录创建新的输出文件，并保留输入副本。',
    hasDir ? '标注为文件夹的条目是只读路径引用，可以直接列目录、读取其中的文件；不要在原目录中创建或修改文件。' : '',
  ].filter(Boolean).join('\n');
}

async function images(files) {
  const out = [];
  for (const file of (files || []).slice(0, MAX_FILES)) {
    const mimeType = analysisImageMime(file);
    if (!mimeType || Number(file.size || 0) > IMAGE_BYTES) continue;
    const stat = await fs.stat(file.path);
    if (!stat.isFile() || stat.size > IMAGE_BYTES) continue;
    const data = await fs.readFile(file.path);
    if (data.length > IMAGE_BYTES) continue;
    out.push({ type: 'image', data: data.toString('base64'), mimeType });
  }
  return out;
}

async function openInput(target, acceptsSize = () => true) {
  const { stamp, same } = require('../conversation/runtime-artifacts.cjs');
  const changed = () => Error('附件文件已变化，请重新添加原文件');
  const original = await fs.lstat(target, { bigint: true });
  const size = Number(original.size);
  if (!original.isFile() || original.nlink !== 1n || size > MAX_BYTES || !acceptsSize(size)) throw changed();
  const expected = stamp(original);
  const verify = async () => {
    const current = await fs.lstat(target, { bigint: true });
    if (!same(stamp(current), expected) || current.nlink !== 1n || await fs.realpath(target) !== target) throw changed();
  };
  const file = await fs.open(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    if (!same(stamp(await file.stat({ bigint: true })), expected)) throw changed();
    await verify();
    return { file, stat: { size }, verify };
  } catch (error) { await file.close(); throw error; }
}

async function readImage(target, acceptsSize) {
  const file = acceptsSize ? target : await fs.realpath(path.resolve(String(target || '')));
  const mimeType = IMAGE_TYPES[path.extname(file).toLowerCase()] || '';
  if (!mimeType) throw new Error('当前附件不是可预览的图片');
  const input = await openInput(file, acceptsSize);
  try {
    const size = input.stat.size;
    if (size > IMAGE_BYTES) throw new Error('图片超过 20 MB，无法在对话中预览');
    const data = await require('node:stream/consumers').buffer(input.file.createReadStream({ start: 0, end: size }));
    await input.verify();
    if (data.length !== size) throw Error('附件已变化，请重新打开');
    if (mimeType === 'image/svg+xml') {
      const png = await require('../svg-preview.cjs').renderSvg(data);
      await input.verify();
      return { file, mimeType: png.mimeType, size, sourceSha256: png.sourceSha256, data: Buffer.from(png.data, 'base64') };
    }
    return { file, mimeType, size, data };
  } finally { await input.file.close(); }
}

module.exports = { stage, prompt, images, analysisImageMime, readImage, openInput, safeName, inside, bytesFromTransport, hasCredentialFile,
  MAX_FILES, MAX_BYTES, IMAGE_BYTES };
