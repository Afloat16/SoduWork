'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const contract = require('../core/plugin-shared-media.cjs');
const resources = require('./plugin-resources');

const verified = new Map();
function blob(profile, key, name, row, sourcePluginId) {
  if (!/^[a-z][a-z0-9-]{1,62}$/.test(key)) throw Error('共享媒体缺少有效的插件标识');
  const id = crypto.createHash('sha256').update(JSON.stringify([key, name, row.sha256, sourcePluginId || ''])).digest('hex');
  return path.join(profile, 'personal-plugin-media', id);
}
function stamp(stat) { return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'); }
function digest(file, size, fresh = false) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.size !== BigInt(size)) throw Object.assign(Error('共享媒体正在更新'), { code: 'EAGAIN' });
  const signature = stamp(stat), cached = verified.get(file);
  if (!fresh && cached?.stamp === signature) return cached.digest;
  const result = require('./conversation/metadata-snapshot.cjs').digest(path.dirname(file), file, size);
  if (stamp(result.stat) !== signature) throw Object.assign(Error('共享媒体正在更新'), { code:'EAGAIN' });
  if (verified.size >= 600) verified.delete(verified.keys().next().value);
  verified.set(file, { stamp: signature, digest: result.revision });
  return result.revision;
}
function verify(file, row, fresh = false) {
  if (digest(file, row.size, fresh) !== row.sha256) throw Error('共享媒体摘要和草稿声明不一致');
}
function copy(source, target, row) {
  const temp = target + '.' + crypto.randomUUID();
  const input = fs.openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const before = fs.fstatSync(input, { bigint:true });
    if (!before.isFile() || before.size !== BigInt(row.size)) throw Error('共享媒体文件大小已变化');
    const out = fs.openSync(temp, 'wx', 0o600);
    try {
      const hash = crypto.createHash('sha256'), buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, row.size || 1));
      let remaining = row.size;
      while (remaining) {
        const count = fs.readSync(input, buffer, 0, Math.min(remaining, buffer.length), null);
        if (!count) break;
        remaining -= count;
        hash.update(buffer.subarray(0, count));
        for (let offset = 0; offset < count;) offset += fs.writeSync(out, buffer, offset, count - offset);
      }
      if (remaining || stamp(fs.fstatSync(input, { bigint:true })) !== stamp(before) ||
          hash.digest('hex') !== row.sha256) throw Error('共享媒体在复制期间已变化');
    } finally { fs.closeSync(out); }
    fs.renameSync(temp, target);
  } finally { fs.closeSync(input); fs.rmSync(temp, { force:true }); }
}
const swept = new Map();
function staging(profile, target) { return path.join(profile, 'Cache', 'personal-plugin-media', path.basename(target)); }
function sweep(directory) {
  if (Date.now() - (swept.get(directory) || 0) < 3600000) return;
  swept.set(directory, Date.now());
  for (const name of fs.readdirSync(directory)) {
    if (!/^[a-f0-9]{64}$/.test(name)) continue;
    const file = path.join(directory, name), stat = fs.lstatSync(file, { throwIfNoEntry:false });
    if (stat?.isFile() && Date.now() - stat.mtimeMs > 7 * 86400000) {
      try { fs.unlinkSync(file); } catch { /* Another import may be using the staged file. */ }
    }
  }
}
function collect(body, root, base, profile, origins, { verifyContents = false } = {}) {
  const index = contract.normalize(body.sharedMedia);
  for (const [name, row] of Object.entries(index)) {
    const origin = origins?.get(name);
    const source = origin?.file || path.join(base, name);
    resources.assertNoLinks(origin?.root || root, source);
    if (!verifyContents || !profile) verify(source, row);
    if (!profile) continue;
    const target = blob(profile, body.key, name, row, body.sourcePluginId);
    fs.mkdirSync(profile, { recursive: true });
    resources.assertNoLinks(profile, target);
    if (fs.existsSync(target)) {
      verify(target, row, verifyContents);
    } else {
      const temporary = staging(profile, target);
      resources.assertNoLinks(profile, temporary);
      fs.mkdirSync(path.dirname(temporary), { recursive:true, mode:0o700 });
      sweep(path.dirname(temporary));
      // Copying streams and verifies the source bytes against the manifest.
      try { verify(temporary, row, verifyContents); } catch { copy(source, temporary, row); continue; }
    }
    if (verifyContents) verify(source, row, true);
  }
  return index;
}
function files(app, body, promote = false, fresh = false) {
  const result = {}, profile = path.resolve(app.getPath('userData'));
  for (const [name, row] of Object.entries(contract.normalize(body.sharedMedia))) {
    const file = blob(profile, body.key, name, row, body.sourcePluginId);
    resources.assertNoLinks(profile, file);
    if (fs.existsSync(file)) { verify(file, row, fresh); result[name] = file; continue; }
    const temporary = staging(profile, file);
    resources.assertNoLinks(profile, temporary);
    verify(temporary, row, fresh);
    if (promote) {
      fs.mkdirSync(path.dirname(file), { recursive:true, mode:0o700 });
      fs.renameSync(temporary, file);
    }
    result[name] = promote ? file : temporary;
  }
  return result;
}
async function prime(app, body, { fresh = false } = {}) {
  if (!body.sharedMedia) return;
  const result = await require('./app-resource-cache.cjs').request({ action:'prime-local-media', profile:app.getPath('userData'),
    key:body.key, sharedMedia:body.sharedMedia, sourcePluginId:body.sourcePluginId, fresh });
  // The main process checks the worker's file identity again on promotion.
  for (const { file, signature, sha256 } of result) {
    if (verified.size >= 600) verified.delete(verified.keys().next().value);
    verified.set(file, { stamp:signature, digest:sha256 });
  }
}
function receipts(app, body, fresh = false) {
  return Object.entries(files(app, body, false, fresh)).map(([name, file]) => {
    verify(file, body.sharedMedia[name]);
    return { file, signature:verified.get(file).stamp, sha256:body.sharedMedia[name].sha256 };
  });
}
function copyToProfile(app, body, profile) {
  fs.mkdirSync(profile, { recursive:true, mode:0o700 });
  for (const [name, file] of Object.entries(files(app, body))) {
    const target = blob(profile, body.key, name, body.sharedMedia[name], body.sourcePluginId);
    resources.assertNoLinks(profile, target);
    fs.mkdirSync(path.dirname(target), { recursive:true, mode:0o700 });
    copy(file, target, body.sharedMedia[name]);
  }
}
function restore(app, body, directory) {
  for (const [name, file] of Object.entries(files(app, body))) {
    const target = path.join(directory, name);
    resources.assertNoLinks(directory, target);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    copy(file, target, body.sharedMedia[name]);
  }
}
function discard(app, removed, retained) {
  const profile = path.resolve(app.getPath('userData')), keep = new Set();
  const paths = body => Object.entries(body?.sharedMedia || {}).map(([name, row]) => blob(profile, body.key, name, row, body.sourcePluginId));
  for (const version of retained) for (const file of paths(version.body)) keep.add(file);
  for (const version of removed) for (const file of paths(version.body)) if (!keep.has(file)) {
    try { resources.assertNoLinks(profile, file); fs.rmSync(file, { force:true }); } catch { /* A playing file can remain locked on Windows. */ }
  }
}
async function response(app, binding, request, name, assertCurrent) {
  assertCurrent();
  const row = contract.normalize(binding.sharedMedia)[name];
  if (!row || !Object.hasOwn(binding.sharedMedia, name)) return new Response(null, { status: 404 });
  const profile = path.resolve(app.getPath('userData')), file = blob(profile, binding.key, name, row, binding.sourcePluginId);
  // Use the package worker for cold integrity checks, including after a restart.
  await require('./app-resource-cache.cjs').request({ action: 'verify-local-media', profile, key: binding.key, sourcePluginId:binding.sourcePluginId, name, row });
  assertCurrent();
  return require('./app-files.cjs').diskResponse({ ...row, type: contract.contentType(name), name: path.basename(name) }, file, request, assertCurrent);
}
module.exports = { collect, copyToProfile, digest, discard, files, prime, receipts, restore, response };
