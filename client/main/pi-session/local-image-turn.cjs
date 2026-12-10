'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { prepare, validate, MAX_BYTES, ImageResultError } = require('./generated-image.cjs');
const JSON_LIMIT = Math.ceil(MAX_BYTES / 3) * 4 + 1024 * 1024;
const INDEX = '.soduwork-media-index.json';
const inFlight = new Map();
const USAGE_ENTRY = 'soduwork.local-image-usage';

function imageReceipt(model, raw, at) {
  if (!require('./local-model-runtime-privacy.cjs').OPAQUE_REFERENCE.test(model) ||
      !require('../conversation/message-time').epoch(at)) return null;
  const values = require('../agent-runtime/usage-values');
  const usage = values.empty();
  const counters = raw && typeof raw === 'object' ? raw : {};
  values.add(usage, { ...counters, requests: 1, inputIncludesCache: true,
    cacheRead: counters.input_tokens_details?.cached_tokens ?? counters.cacheRead });
  usage.quality = usage.total ? 'reported' : 'unknown';
  if (/^[A-Z]{3}$/.test(counters.currency)) usage.currency = counters.currency;
  return { localOnly: true, reportable: false, agent: 'pi', model, at, usage };
}

async function bounded(response, limit, signal) {
  signal.throwIfAborted();
  if (!response?.ok || response.redirected || Number(response.headers?.get('content-length') || 0) > limit) throw Error('Invalid image response');
  const chunks = []; let total = 0;
  const reader = response.body?.getReader?.();
  if (!reader) throw Error('Image response is not streamable');
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read(); if (done) break;
      total += value.byteLength;
      if (total > limit) throw Error('Image response exceeds the local limit');
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  if (!total) throw Error('Image response is empty');
  return Buffer.concat(chunks, total);
}
function outputDirectory(cwd) {
  if (!path.isAbsolute(String(cwd || ''))) throw Error('Image workspace is unavailable');
  const root = path.resolve(cwd), stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Unsafe image workspace');
  const output = path.join(root, 'outputs');
  try { fs.mkdirSync(output, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const dir = fs.lstatSync(output);
  if (!dir.isDirectory() || dir.isSymbolicLink() || path.dirname(fs.realpathSync(output)) !== fs.realpathSync(root)) throw Error('Unsafe image output directory');
  const index = path.join(output, INDEX);
  try {
    const record = fs.lstatSync(index);
    if (!record.isFile() || record.isSymbolicLink() || record.size > 128 * 1024) throw Error('Unsafe image index');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return output;
}
function readIndex(file) {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const data = JSON.parse(fs.readFileSync(fd, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid image index');
      return data;
    } finally { fs.closeSync(fd); }
  } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}

async function existing(output, id, signal) {
  const name = readIndex(path.join(output, INDEX))['local-image:' + id];
  if (!name) return;
  const types = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
  const ext = Object.keys(types).find(ext => name === 'image-' + id + '.' + ext || name === 'image-' + id + '/image-' + id + '.' + ext);
  if (!ext) throw Error('Invalid local image receipt');
  const target = path.join(output, name);
  if (fs.realpathSync(target) !== path.join(fs.realpathSync(output), name) || !fs.lstatSync(target).isFile()) throw Error('Unsafe image output path');
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > MAX_BYTES) throw Error('Invalid local image file');
    const bytes = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) throw Error('Incomplete local image file');
      offset += n;
    }
    const type = await validate({ bytes, signal });
    const current = fs.lstatSync(target);
    if (type !== types[ext] || !current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev ||
        current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) throw Error('Local image receipt changed');
    return { path: target, relative: 'outputs/' + name, name: path.basename(name), size: stat.size, at: stat.mtimeMs,
      primary: true, changedInTurn: false, artifactId: 'local-image-' + id, mimeType: types[ext] };
  } finally { fs.closeSync(fd); }
}
function save(cwd, bytes, id, type) {
  const output = outputDirectory(cwd), name = 'image-' + id + ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' })[type];
  const staging = fs.mkdtempSync(path.join(output, '.image-'));
  const temporaryImage = path.join(staging, name);
  let relative = name, target = path.join(output, name);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  let fd = null, ready = false, published = false, movedDirectory = false;
  try {
    fd = fs.openSync(temporaryImage, flags, 0o600);
    fs.writeFileSync(fd, bytes); fs.fsyncSync(fd);
    fs.closeSync(fd); fd = null;
    outputDirectory(cwd);
    // An exclusive hard link publishes complete bytes without replacing an existing path.
    try { fs.linkSync(temporaryImage, target); }
    catch (error) {
      if (!['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM'].includes(error.code)) throw error;
      // Publish the complete directory in one rename. A competing directory
      // containing an image cannot be overwritten, even without hard links.
      const folder = 'image-' + id;
      outputDirectory(cwd);
      fs.renameSync(staging, path.join(output, folder));
      movedDirectory = true;
      relative = folder + '/' + name;
      target = path.join(output, relative);
    }
    published = true;
    if (fs.realpathSync(target) !== path.join(fs.realpathSync(output), relative)) throw Error('Unsafe image output path');
    const indexFile = path.join(output, INDEX), index = readIndex(indexFile);
    index['local-image:' + id] = relative;
    const temporary = path.join(output, INDEX + '.' + crypto.randomUUID() + '.tmp');
    try {
      fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(Object.entries(index).slice(-500))), { flag: 'wx', mode: 0o600 });
      outputDirectory(cwd);
      fs.renameSync(temporary, indexFile);
    } finally { fs.rmSync(temporary, { force: true }); }
    ready = true;
    return { path: target, relative: 'outputs/' + relative, name, size: bytes.length, at: Date.now(),
      primary: true, changedInTurn: true, artifactId: 'local-image-' + id, mimeType: type };
  } finally {
    if (fd !== null) fs.closeSync(fd);
    if (!movedDirectory) {
      fs.rmSync(temporaryImage, { force: true });
      fs.rmdirSync(staging);
    }
    if (published && !ready) fs.rmSync(target, { force: true });
    if (movedDirectory && !ready) fs.rmdirSync(path.dirname(target));
  }
}
async function generateFile({ handle, selected, localChatRef, text, signal, checkCurrent, onLocalUsage, fetchImpl = global.fetch,
  fileId = crypto.randomUUID(), reuse = false }) {
  const { cwd, deliveryWorkspace } = handle;
  const workspaces = require('../conversation/delivery-workspace.cjs');
  const local = await require('./image-model').resolveLocal(selected, localChatRef);
  if (!local) throw Error('Local image selection is unavailable');
  checkCurrent?.();
  signal.throwIfAborted();
  const output = outputDirectory(workspaces.ensure(cwd, deliveryWorkspace));
  const publish = async bytes => {
    const type = await validate({ bytes, signal });
    signal.throwIfAborted();
    checkCurrent?.();
    return save(workspaces.root(cwd, deliveryWorkspace), bytes, fileId, type);
  };
  const request = () => requestImage({ local, text, signal, onLocalUsage, fetchImpl, fileId, reuse, publish });
  if (!reuse) return request();
  const saved = await existing(output, fileId, signal);
  checkCurrent?.();
  signal.throwIfAborted();
  if (saved) return saved;
  const key = path.join(output, fileId);
  if (!inFlight.has(key)) inFlight.set(key, request().finally(() => inFlight.delete(key)));
  const file = await inFlight.get(key);
  checkCurrent?.();
  signal.throwIfAborted();
  return file;
}
async function requestImage({ local, text, signal, onLocalUsage, fetchImpl, fileId, reuse, publish }) {
  const base = new URL(local.baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw Error('Invalid image provider');
  const combined = AbortSignal.any([signal, AbortSignal.timeout(250000)]);
  await prepare(combined);
  const response = await fetchImpl(local.baseUrl.replace(/\/+$/, '') + '/images/generations', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(reuse ? { 'Idempotency-Key': fileId } : {}), ...(local.key ? { Authorization: 'Bearer ' + local.key } : {}) },
    body: JSON.stringify({ model: local.name, prompt: text, n: 1 }), redirect: 'error', signal: combined,
  });
    const hints = {
      400: '请核对图片模型 ID、请求格式和生成参数。', 422: '请核对图片模型 ID、请求格式和生成参数。',
      401: '请核对 API Key 和所选图片模型的访问权限。', 403: '请核对 API Key 和所选图片模型的访问权限。',
      404: '请核对基础地址、图片模型名称和 /images/generations 接口。',
    };
    if (Object.hasOwn(hints, response.status)) {
      await response.body?.cancel().catch(() => {});
      throw new ImageResultError('图片生成服务返回 HTTP ' + response.status + '，' + hints[response.status]);
    }
  const payload = JSON.parse((await bounded(response, JSON_LIMIT, combined)).toString('utf8'));
  if (Array.isArray(payload?.data) && payload.data.length && onLocalUsage) {
    const receipt = imageReceipt(local.modelRef, payload.usage, Date.now());
    if (receipt) onLocalUsage(receipt);
  }
  const result = payload?.data?.[0]; let bytes;
  if (typeof result?.b64_json === 'string') {
    const raw = result.b64_json;
    if (raw.length > Math.ceil(MAX_BYTES / 3) * 4 || raw.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) throw Error('Invalid image encoding');
    bytes = Buffer.from(raw, 'base64');
    if (bytes.toString('base64') !== raw) throw Error('Invalid image encoding');
  } else if (typeof result?.url === 'string') {
    const url = new URL(result.url, base);
    // The configured provider is the only network destination authorized by this turn.
    if (url.origin !== base.origin || url.username || url.password || url.hash) throw Error('Untrusted image result URL');
    const download = await fetchImpl(url.href, { method: 'GET', redirect: 'error', signal: combined });
    bytes = await bounded(download, MAX_BYTES, combined);
  } else throw Error('Image data is missing');
  combined.throwIfAborted();
  return publish(bytes);
}
async function generate({ handle, selected, text, submissionId, signal, push, emit, onLocalUsage, fetchImpl = global.fetch }) {
  const id = crypto.randomUUID(), generationId = submissionId || id;
  const event = { toolCallId: 'image-' + generationId, toolName: 'generate_image', localOnly: true,
    args: { prompt: text, generationId } };
  push({ type: 'agent_start' });
  handle.appendTaskMessage('user', text, [], '', 'image-user:' + generationId);
  handle.appendTaskTool({ ...event, type: 'tool_execution_start' }, ''); emit({ kind: 'image-generation' });
  try {
    const file = await generateFile({ handle, selected, text, signal, onLocalUsage, fetchImpl, fileId: id });
    handle.appendTaskTool({ ...event, type: 'tool_execution_end', isError: false,
      result: { content: [{ type: 'text', text: JSON.stringify({ file: file.relative }) }] } }, '');
    handle.appendTaskMessage('assistant', '图片已生成。\n\n[查看图片](' + file.relative + ')', [], '', 'image-result:' + generationId);
    emit({ kind: 'settled', mediaArtifact: file });
    return { ok: true, artifact: file };
  } catch (error) {
    const cancelled = signal.aborted;
    const reason = cancelled ? '已停止等待本地图片生成，请先检查本机成果后再决定是否重新生成。'
      : error instanceof ImageResultError ? error.message : '本地图片生成未完成，请检查本机模型设置和输出目录后重试；服务端可能已处理请求。';
    handle.appendTaskTool({ ...event, type: 'tool_execution_end', isError: true, result: { content: [{ type: 'text', text: reason }] } }, '');
    handle.appendTaskMessage('assistant', reason, [], '', 'image-error:' + generationId);
    return cancelled ? { ok: true, cancelled: true } : { ok: false, reason, retrySafe: false };
  } finally { push({ type: 'agent_settled' }); emit({ kind: 'settled' }); }
}
module.exports = { generate, generateFile, imageReceipt, USAGE_ENTRY, MAX_BYTES, JSON_LIMIT };
