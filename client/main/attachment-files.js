'use strict';

/* Task attachment viewing belongs to Electron's trusted main process.
   Bind signed attachment URLs to the active Hub. For saved evidence containing
   only an attachment ID, request a signed URL under the current account. */
const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { marked } = require('../core/markdown.js');
const { isSvg } = require('./conversation/svg-source.cjs');

const ATTACHMENT_PATH = /^\/api\/v1\/attachments\/([A-Za-z0-9-]{8,64})$/;
const ATTACHMENT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TICKET = /^[A-Za-z0-9._~-]{16,4096}$/;
const INLINE_PREVIEW_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp',
  'image/bmp', 'image/avif', 'image/x-icon',
  'application/pdf', 'application/json',
  'text/plain', 'text/markdown', 'text/csv',
]);
const PASSIVE_PREVIEW_EXTENSIONS = new Map([
  ['.txt', 'text/plain'], ['.csv', 'text/csv'], ['.json', 'application/json'],
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp'], ['.bmp', 'image/bmp'],
  ['.avif', 'image/avif'], ['.ico', 'image/x-icon'], ['.pdf', 'application/pdf'],
]);
// Opening received files is not permission to execute programs or shell scripts.
const SYSTEM_OPEN_EXTENSIONS = new Set([
  // Office and rich-document formats are intentionally handed to the OS.
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.rtf',
  '.pages', '.numbers', '.key',
  // Packaged/complex deliverables are also opened by the user's archive app;
  // they are never rendered as untrusted web content in the workbench.
  '.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.tgz', '.iso',
  '.html', '.htm',
]);
function canOpenWithSystem(filename) { return SYSTEM_OPEN_EXTENSIONS.has(path.extname(String(filename || '')).toLowerCase()); }
const MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024;
const MAX_MARKDOWN_PREVIEW_BYTES = 2 * 1024 * 1024;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

let DEPS = null;
let TEMP_ROOT = '';
const TEMP_COPIES = new Map();
const CLEANUP_RECEIPT = '.retry-preview-cleanup.json';
const SYNC_CLEANUP_BYTES = 4 * 1024 * 1024;
// Node forwards numeric open flags to libuv. UV_FS_O_EXLOCK denies all sharing on Windows.
const VIEWER_CLEANUP_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) |
  (fs.constants.O_NONBLOCK || 0) | (process.platform === 'win32' ? 0x10000000 : 0);
const PREVIEWS = new Map();
const LOCAL_PREVIEWS = new WeakMap();

function normalizedType(raw) {
  return String(raw || '').split(';', 1)[0].trim().toLowerCase();
}

function isInlinePreview(raw) {
  return INLINE_PREVIEW_TYPES.has(normalizedType(raw));
}

function isMarkdownFilename(filename) {
  return /\.(?:md|markdown|mdown)$/i.test(String(filename || ''));
}

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[character]));
}

function renderMarkdownPreview(filename, data) {
  const source = Buffer.from(data || []).subarray(0, MAX_MARKDOWN_PREVIEW_BYTES)
    .toString('utf8').replace(/^\uFEFF/, '');
  const renderer = new marked.Renderer();
  // Markdown attachments are untrusted shared bytes. Keep the preview static,
  // strip raw HTML and images, and leave links inert behind the native window's
  // navigation guard. This gives headings, lists and code blocks a useful view
  // without turning a shared document into executable content.
  renderer.html = token => escapeHtml(token.text || '');
  renderer.image = token => escapeHtml(token.text || '');
  renderer.link = function (token) {
    const label = this.parser.parseInline(token.tokens || [], this.parser.textRenderer);
    const href = String(token.href || '');
    if (!/^(?:https?:|mailto:)/i.test(href)) return label;
    const title = token.title ? ' title="' + escapeHtml(token.title) + '"' : '';
    return '<a href="' + escapeHtml(href) + '"' + title + ' rel="noreferrer noopener">' + label + '</a>';
  };
  let body;
  try { body = marked.parse(source, { gfm: true, breaks: false, renderer }); }
  catch (_) { body = '<pre>' + escapeHtml(source) + '</pre>'; }
  const title = escapeHtml(path.basename(filename || 'Markdown'));
  const truncated = Buffer.from(data || []).length > MAX_MARKDOWN_PREVIEW_BYTES;
  const notice = truncated ? '<p class="notice">仅显示前 2 MB，完整内容请下载原文件。</p>' : '';
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\';">' +
    '<title>' + title + '</title><style>' +
    ':root{color-scheme:light dark}body{margin:0;padding:32px 40px;background:#fff;color:#1f2329;font:15px/1.75 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;overflow-wrap:anywhere}' +
    'main{max-width:960px;margin:0 auto}h1,h2,h3,h4,h5,h6{line-height:1.35;margin:1.3em 0 .55em}h1{font-size:2em;border-bottom:1px solid #d8dee4;padding-bottom:.25em}h2{font-size:1.55em;border-bottom:1px solid #d8dee4;padding-bottom:.2em}p,ul,ol,blockquote,pre,table{margin:0 0 1em}blockquote{border-left:4px solid #d0d7de;color:#57606a;padding:0 1em;margin-left:0}code{padding:.15em .35em;background:#f0f2f4;border-radius:4px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:max(12px,.9em)}pre{padding:14px 16px;overflow:auto;background:#f6f8fa;border-radius:8px}pre code{padding:0;background:transparent}a{color:#0969da}table{border-collapse:collapse;display:block;overflow:auto}th,td{border:1px solid #d0d7de;padding:6px 12px;text-align:left}.notice{padding:10px 12px;color:#9a6700;background:#fff8c5;border:1px solid #d4a72c;border-radius:6px}' +
    '@media(prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3}h1,h2{border-color:#30363d}blockquote{border-color:#3b434b;color:#8b949e}code,pre{background:#161b22}a{color:#58a6ff}.notice{color:#d29922;background:#3b2f00;border-color:#6e5c00}}' +
    '</style></head><body><main data-user-content>' + notice + body + '</main></body></html>';
}

function safeFilename(raw, fallback) {
  let name = path.basename(String(raw || '')).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
  name = name.replace(/[. ]+$/g, '');
  if (Buffer.byteLength(name, 'utf8') > 180) {
    // Preview routing and system associations depend on the final extension.
    const extension = path.extname(name);
    const suffix = Buffer.byteLength(extension, 'utf8') < 180 ? extension : '';
    let shortened = '', bytes = Buffer.byteLength(suffix, 'utf8');
    for (const character of suffix ? name.slice(0, -suffix.length) : name) {
      const size = Buffer.byteLength(character, 'utf8');
      if (bytes + size > 180) break;
      shortened += character;
      bytes += size;
    }
    name = shortened + suffix;
  }
  if (!name || WINDOWS_RESERVED.test(name)) name = String(fallback || 'attachment');
  return name;
}

function parseAttachmentUrl(raw, trustedHub, mode) {
  let hub;
  let target;
  try {
    hub = new URL(String(trustedHub || '').trim());
    target = new URL(String(raw || '').trim(), hub.origin);
  } catch (_) {
    throw new Error('\u9644\u4ef6\u5730\u5740\u65e0\u6548\uff0c\u8bf7\u5237\u65b0\u4efb\u52a1\u540e\u91cd\u8bd5');
  }
  if (!/^https?:$/.test(hub.protocol) || target.origin !== hub.origin ||
      target.username || target.password || target.hash) {
    throw new Error('\u9644\u4ef6\u4e0d\u5c5e\u4e8e\u5f53\u524d SoduWork \u73af\u5883');
  }
  const match = ATTACHMENT_PATH.exec(target.pathname);
  if (!match) throw new Error('\u9644\u4ef6\u5730\u5740\u4e0d\u5728\u5141\u8bb8\u7684\u8303\u56f4\u5185');
  const ticket = String(target.searchParams.get('ticket') || '');
  if (!TICKET.test(ticket)) throw new Error('\u9644\u4ef6\u8bbf\u95ee\u51ed\u8bc1\u5df2\u5931\u6548\uff0c\u8bf7\u5237\u65b0\u4efb\u52a1\u540e\u91cd\u8bd5');
  const clean = new URL(hub.origin + target.pathname);
  clean.searchParams.set('ticket', ticket);
  if (mode === 'preview') clean.searchParams.set('mode', 'preview');
  return { id: match[1], url: clean.href };
}

function identityFor(event) {
  const identity = DEPS.identityOf(DEPS.app);
  if (!identity || !identity.hub) throw new Error('\u5f53\u524d\u73af\u5883\u5c1a\u672a\u5b8c\u6210\u8bbe\u5907\u8ba4\u8bc1');
  const parent = DEPS.BrowserWindow.fromWebContents(event.sender);
  if (!parent || parent.isDestroyed()) throw new Error('\u5f53\u524d\u7a97\u53e3\u5df2\u7ecf\u5173\u95ed');
  const owner = (DEPS.ownerOf || require('./device-auth').localOwner)(DEPS.app);
  // Capture an immutable identity snapshot so account changes cannot mutate away delayed-result checks.
  return { identity: { ...identity }, owner, parent };
}

function assertCurrent(event, found) {
  let current;
  try { current = identityFor(event); } catch (_) {}
  if (!current || current.parent !== found.parent || current.owner !== found.owner ||
      ['hub', 'clientId', 'secret'].some(key => current.identity[key] !== found.identity[key])) {
    throw Object.assign(new Error('附件操作已取消：账号、服务或窗口已切换，请重新打开附件'), { code: 'ATTACHMENT_CONTEXT_CHANGED' });
  }
}

function statusError(status) {
  if (status === 401 || status === 403) return '\u9644\u4ef6\u8bbf\u95ee\u51ed\u8bc1\u5df2\u5931\u6548\uff0c\u8bf7\u5237\u65b0\u4efb\u52a1\u540e\u91cd\u8bd5';
  if (status === 404) return '\u9644\u4ef6\u4e0d\u5b58\u5728\u6216\u4f60\u6ca1\u6709\u67e5\u770b\u6743\u9650';
  if (status === 413) return '\u9644\u4ef6\u592a\u5927\uff0c\u65e0\u6cd5\u5728\u5ba2\u6237\u7aef\u4e2d\u6253\u5f00';
  return '\u9644\u4ef6\u6682\u65f6\u6ca1\u6709\u52a0\u8f7d\u6210\u529f\uff08HTTP ' + status + '\uff09';
}

async function authenticatedIdentity(event, found) {
  const current = await (DEPS.authenticatedIdentityOf || DEPS.identityOf)(DEPS.app);
  assertCurrent(event, found);
  if (!current || ['hub', 'clientId', 'secret'].some(key => current[key] !== found.identity[key]))
    throw Error('附件操作已取消：账号或服务已切换，请重新打开附件');
  return { ...current };
}

async function refreshAttachment(event, found, parsed, mode) {
  const identity = await authenticatedIdentity(event, found);
  const response = await (DEPS.fetchAuthenticated || require('./device-auth-request').fetchWithDeviceAuthRetry)(
    identity, new URL('/api/v1/attachments/' + parsed.id + '/access', identity.hub).href,
    { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000) });
  assertCurrent(event, found);
  if (!response.ok) throw Error(statusError(response.status));
  const bytes = await require('./library-binary.cjs').readResponse(response, 16 * 1024);
  const data = JSON.parse(bytes.toString('utf8'));
  const next = parseAttachmentUrl(data.url, identity.hub, mode);
  if (data.attachmentId !== parsed.id || next.id !== parsed.id) throw Error('附件访问凭证与文件不匹配');
  assertCurrent(event, found);
  return next;
}

async function fetchAttachmentResponse(url, identity, renew) {
  const options = { redirect: 'manual', signal: AbortSignal.timeout(60000) };
  let response = identity
    ? await (DEPS.fetchAuthenticated || require('./device-auth-request').fetchWithDeviceAuthRetry)(identity, url, options)
    : await DEPS.net.fetch(url, options);
  if (response.status === 401 && renew) {
    await response.body?.cancel?.().catch(() => {});
    // Refresh only the validated attachment through its current account ACL, once.
    const next = await renew();
    response = await fetchAttachmentResponse(next.url);
  }
  if (response.status >= 300 && response.status < 400) {
    throw new Error('\u9644\u4ef6\u670d\u52a1\u8fd4\u56de\u4e86\u4e0d\u5b89\u5168\u7684\u8df3\u8f6c');
  }
  if (!response.ok) {
    const { message, retryable } = await require('./delivery-download-error.cjs').failure(response, statusError(response.status));
    const error = new Error(message);
    if (retryable) error.code = 'ATTACHMENT_UNAVAILABLE';
    throw error;
  }
  return response;
}

async function fetchAttachment(url, identity, renew) {
  const response = await fetchAttachmentResponse(url, identity, renew);
  const data = await require('./library-binary.cjs').readResponse(response, MAX_ATTACHMENT_BYTES);
  const rawType = response.headers.get('content-type') || '';
  const charset = /;\s*charset\s*=\s*"?([a-z0-9_-]{1,40})(?:"|\s|;|$)/i.exec(rawType);
  return { data, contentType: normalizedType(rawType), charset: charset ? charset[1] : 'utf-8' };
}

function saveAttachment(target, data, assertActive) {
  // Finish writing beside the destination before replacing an existing user file.
  const temporary = path.join(path.dirname(target), '.soduwork-attachment-' + require('node:crypto').randomUUID() + '.tmp');
  let fd, owned = false;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    owned = true;
    fs.writeFileSync(fd, data);
    fs.closeSync(fd); fd = undefined;
    assertActive();
    require('./verified-file-replace.cjs').replaceFileSync(temporary, target);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (owned) {
      try { fs.unlinkSync(temporary); } catch (_) { /* Replacement consumes the staging file. */ }
    }
  }
}

async function saveArchive(response, target, assertActive) {
  // ZIP downloads can exceed IPC's binary limit. Stream to a sibling temporary
  // file and replace the destination only after the complete response is verified.
  const temporary = target + '.' + require('node:crypto').randomUUID() + '.tmp';
  let fd, reader;
  try {
    const limit = 2 * 1024 * 1024 * 1024;
    if (Number(response.headers.get('content-length')) > limit) throw Error('交付压缩包超过下载上限');
    reader = response.body?.getReader();
    if (!reader) throw Error('交付压缩包内容为空');
    fd = fs.openSync(temporary, 'wx', 0o600);
    let size = 0;
    const hash = require('node:crypto').createHash('sha256');
    for (;;) {
      const {done, value} = await reader.read();
      assertActive();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw Error('交付压缩包超过下载上限');
      hash.update(value);
      for (let at = 0; at < value.byteLength;) {
        const written = fs.writeSync(fd, value, at, value.byteLength - at);
        if (!written) throw Error('交付压缩包写入失败，请检查保存位置');
        at += written;
      }
    }
    const expected = response.headers.get('x-artifact-sha256');
    if (!size || (expected && hash.digest('hex') !== expected)) throw Error('交付压缩包校验失败，请重新下载');
    fs.closeSync(fd); fd = undefined;
    assertActive();
    require('./verified-file-replace.cjs').replaceFileSync(temporary, target);
  } finally {
    try { await reader?.cancel(); } catch (_) { /* The completed stream may already be closed. */ }
    reader?.releaseLock();
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch (_) { /* A successful replacement consumes the temporary file. */ }
  }
}

function downloadSource(payload, found) {
  // Task attachment metadata also contains taskId. Only a bundle request selects the archive route.
  // Retain identifier-only requests from older renderers without authenticating renderer URLs.
  const bundle = payload.deliveryBundle === true ||
    (payload.taskId !== undefined && !payload.url && !payload.id && !payload.attachmentId);
  if (!bundle) return parseAttachmentUrl(payload.url, found.identity.hub);
  // Build the sole supported archive route from identifiers; never authenticate a renderer URL.
  const valid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
  if (!valid(payload.taskId) || (payload.artifactVersionId && !valid(payload.artifactVersionId)))
    throw Error('交付版本无效，请刷新需求后重试');
  if (payload.url) throw Error('交付压缩包地址无效');
  return { id: payload.taskId + '.zip', identity: found.identity,
    url: String(found.identity.hub).replace(/\/+$/, '') + '/api/v1/tasks/' +
      encodeURIComponent(payload.taskId) + '/artifacts.zip' + (payload.artifactVersionId
        ? '?artifactVersionId=' + encodeURIComponent(payload.artifactVersionId) : '') };
}

function previewKey(event) {
  return String(event.sender.id);
}

function closePreview(key) {
  const current = PREVIEWS.get(key);
  PREVIEWS.delete(key);
  if (current && !current.isDestroyed()) current.close();
}

function closeLocalPreview(handle) {
  const win = LOCAL_PREVIEWS.get(handle);
  if (win && !win.isDestroyed()) win.close();
}

async function showInline(event, filename, result, parent, assertActive, { owner, signal } = {}) {
  assertActive();
  const key = previewKey(event);
  closePreview(key);
  const win = new DEPS.BrowserWindow({
    parent,
    modal: false,
    width: 1040,
    height: 760,
    minWidth: 620,
    minHeight: 420,
    show: false,
    title: 'SoduWork \u00b7 ' + filename,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      javascript: false,
      webSecurity: true,
      plugins: true,
      spellcheck: false,
      partition: 'soduwork-attachment-preview-' + key,
    },
  });
  PREVIEWS.set(key, win);
  const previewSession = win.webContents.session;
  const denyDownload = (downloadEvent) => downloadEvent.preventDefault();
  const closeOnSignOut = () => { if (!win.isDestroyed()) win.close(); };
  if (owner) LOCAL_PREVIEWS.set(owner, win);
  signal?.addEventListener('abort', closeOnSignOut, { once: true });
  win.on('closed', () => {
    if (owner && LOCAL_PREVIEWS.get(owner) === win) LOCAL_PREVIEWS.delete(owner);
    if (PREVIEWS.get(key) === win) PREVIEWS.delete(key);
    signal?.removeEventListener('abort', closeOnSignOut);
    previewSession.removeListener('will-download', denyDownload);
  });
  previewSession.setPermissionRequestHandler(
    (_webContents, _permission, callback) => callback(false));
  previewSession.setPermissionCheckHandler(() => false);
  previewSession.on('will-download', denyDownload);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (navigationEvent, url) => {
    if (/^data:/i.test(url)) return;
    navigationEvent.preventDefault();
  });
  // Markdown gets a static, sanitized document so shared headings, lists and
  // code blocks are readable. Other text formats remain literal text.
  const markdown = isMarkdownFilename(filename);
  const mime = markdown ? 'text/html;charset=utf-8' : (/^(?:text\/|application\/json$)/.test(result.contentType)
    ? 'text/plain;charset=' + result.charset : result.contentType);
  const payload = markdown ? Buffer.from(renderMarkdownPreview(filename, result.data), 'utf8') : result.data;
  const dataUrl = 'data:' + mime + ';base64,' + payload.toString('base64');
  const closeOwnWindow = () => {
    if (PREVIEWS.get(key) === win) closePreview(key);
    else if (!win.isDestroyed()) win.close();
  };
  // Revalidate identity before showing a native window, not only when download starts.
  win.once('ready-to-show', () => {
    try { assertActive(); if (!win.isDestroyed()) win.show(); }
    catch (_) { closeOwnWindow(); }
  });
  try {
    await win.loadURL(dataUrl);
    assertActive();
    if (win.isDestroyed()) throw new Error('预览窗口已关闭');
  } catch (error) {
    closeOwnWindow();
    if (error.code === 'ATTACHMENT_CONTEXT_CHANGED') throw error;
    throw new Error('附件预览窗口加载失败，请下载后查看');
  }
}

function ensureTempRoot() {
  if (TEMP_ROOT) return TEMP_ROOT;
  let base = fs.realpathSync.native(DEPS.app.getPath('temp'));
  for (const name of ['SoduWork', 'attachment-preview']) {
    base = path.join(base, name);
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(base).isDirectory()) throw Error('附件临时目录不可用');
  }
  void retryPreviewCleanup(base);
  TEMP_ROOT = fs.mkdtempSync(path.join(base, 'session-'));
  return TEMP_ROOT;
}

function fileStamp(stat) {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function rememberCopy(target, stat, sha256) {
  const dir = path.dirname(target);
  TEMP_COPIES.set(target, { session: path.basename(path.dirname(dir)), dir: path.basename(dir),
    name: path.basename(target), stamp: fileStamp(stat), sha256 });
}

// Return true only when a subsequent application session should retry this file.
function retireCopy(root, row, budget) {
  if (row?.session !== path.basename(root) || typeof row.dir !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(row.dir)
      || !row.name || safeFilename(row.name) !== row.name || !/^[a-f0-9]{64}$/.test(row.sha256)) return false;
  const dir = path.join(root, row.dir), target = path.join(dir, row.name);
  let claimed, fd;
  function finish(matches, retry = false) {
    try {
      if (matches && !path.relative(dir, fs.realpathSync.native(dir))) {
        fs.unlinkSync(claimed);
        claimed = null;
        try { fs.rmdirSync(dir); } catch (_) {} // Preserve separately saved documents.
      }
    } catch (_) { retry = true; }
    finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
      // An exclusive link restores the name without overwriting a concurrent save.
      // If both files exist, the retained copy still has its recognizable name and extension.
      if (claimed) try {
        if (!path.relative(dir, fs.realpathSync.native(dir))) { fs.linkSync(claimed, target); fs.unlinkSync(claimed); }
      } catch (_) {}
    }
    return retry;
  }
  try {
    if (!fs.lstatSync(dir).isDirectory() || path.relative(dir, fs.realpathSync.native(dir))) return false;
    const stat = fs.lstatSync(target, { bigint: true });
    if (!stat.isFile() || fileStamp(stat) !== row.stamp) return false;
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size)) return false;
    if (budget && size > budget.bytes) return true;
    if (budget) budget.bytes -= size;
    // A Windows viewer may allow renames while retaining a writable handle.
    if (process.platform === 'win32') fs.closeSync(fs.openSync(target, VIEWER_CLEANUP_FLAGS));
    // Claim the pathname before checking its contents. A later save to the viewer's
    // original path can never be removed by this cleanup.
    const pending = path.join(dir, 'retained-' + randomUUID() + '-' + row.name);
    fs.renameSync(target, pending);
    claimed = pending;
    fd = fs.openSync(claimed, VIEWER_CLEANUP_FLAGS);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev ||
        opened.birthtimeNs !== stat.birthtimeNs || opened.size !== stat.size) return finish(false);
    const hash = createHash('sha256');
    const complete = () => {
      const matches = hash.digest('hex') === row.sha256 && fileStamp(fs.fstatSync(fd, { bigint: true })) === fileStamp(opened);
      fs.closeSync(fd); fd = undefined;
      return finish(matches && fileStamp(fs.lstatSync(claimed, { bigint: true })) === fileStamp(opened));
    };
    if (!budget && size) {
      return (async () => {
        try {
          const stream = fs.createReadStream(claimed, { fd, autoClose: false, start: 0, end: size - 1 });
          for await (const chunk of stream) hash.update(chunk);
          return complete();
        } catch (_) { return finish(false, true); }
      })();
    }
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, size));
    for (let at = 0; at < size;) {
      const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - at), at);
      if (!count) return finish(false);
      hash.update(buffer.subarray(0, count)); at += count;
    }
    return complete();
  } catch (error) {
    if (!claimed && error.code === 'ENOENT') {
      // Another starting process may have claimed this path and still need its retry receipt.
      try {
        return fs.readdirSync(dir).some(name => name.startsWith('retained-') && name.endsWith('-' + row.name));
      } catch (_) { return false; }
    }
    return finish(false, error.code !== 'ENOENT');
  }
}

async function retryPreviewCleanup(base) {
  let entries;
  try { entries = await fs.promises.readdir(base, { withFileTypes: true }); } catch (_) { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^session-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    const root = path.join(base, entry.name), receipt = path.join(root, CLEANUP_RECEIPT);
    try {
      if (path.relative(root, fs.realpathSync.native(root))) continue;
      const stat = fs.lstatSync(receipt);
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) continue;
      const rows = JSON.parse(fs.readFileSync(receipt, 'utf8'));
      if (!Array.isArray(rows)) continue;
      let pending = false;
      for (const row of rows) if (await retireCopy(root, row)) pending = true;
      if (!pending) {
        fs.unlinkSync(receipt);
        fs.rmdirSync(root);
      }
    } catch (_) {} // Active sessions have no receipt. A locked copy can be retried later.
  }
}

async function openWithSystem(event, parsed, filename, downloaded, found) {
  if (!canOpenWithSystem(filename)) throw new Error('此类附件不支持直接打开，请下载后自行检查；不会自动运行程序或脚本');
  const result = downloaded || await fetchAttachment(parsed.url);
  assertCurrent(event, found);
  return openDocumentCopy(safeFilename(filename, parsed.id), result.data.length,
    () => Readable.from([result.data]), () => assertCurrent(event, found), '系统没有可打开这个文件的应用：');
}

// Present bytes from a file descriptor already authorized by the conversation IPC.
async function previewLocalDocument(event, filename, file, stat, assertActive, { verifySource = async () => {}, owner, signal } = {}) {
  const ext = path.extname(filename).toLowerCase();
  const type = PASSIVE_PREVIEW_EXTENSIONS.get(ext) || (ext === '.tsv' || isMarkdownFilename(filename) ? 'text/plain' : '');
  if (!require('../core/input-attachment-types.js').isDocument(filename) || (!type && !canOpenWithSystem(filename)))
    throw Error('当前附件格式不支持直接打开');
  assertActive();
  const createStream = () => file.createReadStream({ start: 0, end: stat.size });
  if (type && stat.size <= MAX_ATTACHMENT_BYTES) {
    const stream = createStream();
    const data = await require('node:stream/consumers').buffer(stream);
    await verifySource();
    if (data.length !== stat.size) throw Error('附件已变化，请重新打开');
    const parent = DEPS.BrowserWindow.fromWebContents(event.sender);
    await showInline(event, filename, { data, contentType: type, charset: 'utf-8' }, parent, assertActive, { owner, signal });
    return { ok: true, native: true };
  }
  // Stream large documents and Office files to an independent copy for the system viewer.
  return openDocumentCopy(filename, stat.size, createStream, async () => { await verifySource(); assertActive(); });
}

async function openDocumentCopy(filename, size, createStream, verifySource, openError = '系统无法打开这份附件：') {
  const dir = await fs.promises.mkdtemp(path.join(ensureTempRoot(), 'document-'));
  const copy = path.join(dir, safeFilename(filename, 'attachment'));
  try {
    const hash = createHash('sha256');
    await require('node:stream/promises').pipeline(createStream(), async function* (chunks) {
      for await (const chunk of chunks) { hash.update(chunk); yield chunk; }
    }, fs.createWriteStream(copy, { flags: 'wx', mode: 0o600 }));
    const stat = await fs.promises.lstat(copy, { bigint: true });
    if (!stat.isFile() || stat.size !== BigInt(size)) throw Error('附件已变化，请重新打开');
    rememberCopy(copy, stat, hash.digest('hex'));
    await verifySource();
    const error = await DEPS.shell.openPath(copy);
    if (error) throw Error(openError + error);
    return { ok: true, external: true };
  } catch (error) {
    const row = TEMP_COPIES.get(copy);
    if (row) {
      if (!retireCopy(path.dirname(dir), row, { bytes: SYNC_CLEANUP_BYTES })) TEMP_COPIES.delete(copy);
    } else {
      // The copy was never handed to a viewer.
      await fs.promises.unlink(copy).catch(() => {});
      await fs.promises.rmdir(dir).catch(() => {});
    }
    throw error;
  }
}

async function preview(event, raw) {
  const payload = raw || {};
  const found = identityFor(event);
  const parsed = parseAttachmentUrl(payload.url, found.identity.hub, 'preview');
  const filename = safeFilename(payload.filename, parsed.id);
  let result;
  try {
    result = await fetchAttachment(parsed.url, undefined, () => refreshAttachment(event, found, parsed, 'preview'));
  } catch (error) {
    assertCurrent(event, found);
    if (payload.inlineImage === true && (error?.code === 'ATTACHMENT_UNAVAILABLE' || error?.name === 'TimeoutError'))
      return { ok: false, code: 'IMAGE_PREVIEW_TEMPORARY', reason: error.message };
    throw error;
  }
  assertCurrent(event, found);
  // Local message uploads intentionally store a generic MIME type. Route only
  // known passive extensions to existing isolated viewers, never the OS shell.
  // Explicit server types, including HTML and SVG, remain authoritative.
  if (!result.contentType || result.contentType === 'application/octet-stream') {
    result.contentType = PASSIVE_PREVIEW_EXTENSIONS.get(path.extname(filename).toLowerCase()) || result.contentType;
  }
  if (payload.inlineText === true) {
    if (!/\.(?:md|markdown|txt)$/i.test(filename)) return { ok: false, reason: '这份附件不支持文本预览' };
    const cap = 2 * 1024 * 1024;
    return { ok: true, text: result.data.subarray(0, cap).toString('utf8'),
      tooBig: result.data.length > cap, size: result.data.length };
  }
  // SVG is active as a document. Accept generic upload types only for .svg
  // files, reject conflicting names/types and return only a rasterized copy.
  if (isSvg(filename, result.contentType)) {
    const ext = path.extname(filename).toLowerCase();
    const compatible = isSvg('', result.contentType) ||
      ['', 'application/octet-stream', 'text/plain', 'text/xml', 'application/xml'].includes(result.contentType);
    let png;
    if ((!ext || ext === '.svg') && compatible) {
      try { png = await require('./svg-preview.cjs').renderSvg(result.data); }
      catch (error) {
        if (payload.inlineImage === true) return { ok: false, reason: error.message };
        throw error;
      }
      assertCurrent(event, found);
    }
    if (!png) {
      if (payload.inlineImage === true) return { ok: false, reason: '这份附件不是支持内嵌预览的图片' };
      throw Error('这份附件不支持直接打开');
    }
    if (payload.inlineImage === true) return { ok: true, ...png };
    result.contentType = png.mimeType;
    result.data = Buffer.from(png.data, 'base64');
  }
  // Opt-in from the shared renderer preview; never return HTML/SVG as image data.
  if (payload.inlineImage === true && isInlinePreview(result.contentType) &&
      result.contentType.startsWith('image/')) {
    if (result.data.length > 20 * 1024 * 1024) return { ok: false, reason: '图片超过 20 MB，请下载后查看' };
    return { ok: true, mimeType: result.contentType, data: result.data.toString('base64') };
  }
  if (payload.inlineImage === true) return { ok: false, reason: '这份附件不是支持内嵌预览的图片' };
  if (!isInlinePreview(result.contentType) && !isMarkdownFilename(filename)) {
    const downloadUrl = parseAttachmentUrl(payload.url, found.identity.hub);
    return openWithSystem(event, downloadUrl, filename, result, found);
  }
  await showInline(event, filename, result, found.parent, () => assertCurrent(event, found));
  return { ok: true, native: true };
}

async function download(event, raw) {
  const payload = raw || {};
  const found = identityFor(event);
  const idOnly = payload.deliveryBundle !== true && (payload.url == null || payload.url === '') &&
    typeof payload.attachmentId === 'string' && ATTACHMENT_UUID.test(payload.attachmentId);
  const parsed = idOnly ? { id: payload.attachmentId } : downloadSource(payload, found);
  const filename = safeFilename(payload.filename, parsed.id);
  const picked = await DEPS.dialog.showSaveDialog(found.parent, require("./native-locale.cjs").dialogOptions({
    title: '\u4e0b\u8f7d\u9644\u4ef6',
    defaultPath: path.join(DEPS.app.getPath('downloads'), filename),
    buttonLabel: '\u4fdd\u5b58',
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  }));
  if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
  assertCurrent(event, found);
  if (parsed.identity) {
    const response = await fetchAttachmentResponse(parsed.url, await authenticatedIdentity(event, found));
    await saveArchive(response, picked.filePath, () => assertCurrent(event, found));
    return { ok: true };
  }
  const renew = () => refreshAttachment(event, found, parsed);
  const source = idOnly ? await renew() : parsed;
  const result = await fetchAttachment(source.url, undefined, idOnly ? undefined : renew);
  assertCurrent(event, found);
  saveAttachment(picked.filePath, result.data, () => assertCurrent(event, found));
  return { ok: true };
}

async function readBinary(event, raw) {
  const payload = raw || {};
  const found = identityFor(event);
  const parsed = downloadSource(payload, found);
  const filename = safeFilename(payload.filename, parsed.id);
  const result = await fetchAttachment(parsed.url, parsed.identity ? await authenticatedIdentity(event, found) : undefined,
    parsed.identity ? undefined : () => refreshAttachment(event, found, parsed));
  assertCurrent(event, found);
  return { ok: true, name: filename, size: result.data.length,
    mimeType: result.contentType || 'application/octet-stream', data: result.data.toString('base64') };
}

function cleanup() {
  PREVIEWS.forEach((_win, key) => closePreview(key));
  if (!TEMP_ROOT) return;
  try {
    if (fs.lstatSync(TEMP_ROOT).isDirectory() && !path.relative(TEMP_ROOT, fs.realpathSync.native(TEMP_ROOT))) {
      const budget = { bytes: SYNC_CLEANUP_BYTES };
      const pending = [...TEMP_COPIES.values()].filter(row => retireCopy(TEMP_ROOT, row, budget));
      if (pending.length) {
        fs.writeFileSync(path.join(TEMP_ROOT, CLEANUP_RECEIPT), JSON.stringify(pending), { flag: 'wx', mode: 0o600 });
      } else {
        fs.rmdirSync(TEMP_ROOT);
      }
    }
  } catch (_) {} // Edited viewer copies and any unrelated entries belong to the user.
  TEMP_COPIES.clear();
  TEMP_ROOT = '';
}

function install(deps) {
  DEPS = deps;
  deps.ipcMain.handle('attachment-preview', preview);
  deps.ipcMain.handle('attachment-download', download);
  deps.ipcMain.handle('attachment-read-binary', readBinary);
  deps.app.once('before-quit', cleanup);
}

module.exports = {
  install,
  normalizedType,
  isInlinePreview,
  safeFilename,
  parseAttachmentUrl,
  MAX_ATTACHMENT_BYTES, canOpenWithSystem, openDocumentCopy, previewLocalDocument, closeLocalPreview,
  isMarkdownFilename, renderMarkdownPreview,
};
