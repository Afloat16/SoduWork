'use strict';

/*
 * Materialize the selected delivery batch into an account- and session-scoped cache before local
 * preview. Include output and supporting assets, exclude process evidence, deduplicate
 * names, and verify evidence_meta.sha256. Keep limits, temporary writes, and symlink
 * protections aligned with cloud-output-cache.materialize.
 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { fetchWithDeviceAuthRetry } = require('../device-auth-request');
const { mtimeMs } = require('../file-stat-time.cjs');
const outputCache = require('../conversation/cloud-output-cache');
const deliveryContract = require('../conversation/delivery-contract');

/* Share delivery evidence labels with cloud-output-cache; verification screenshots and process artifacts are not deliverables. */
const EVIDENCE = new Set(['evidence', 'deploy_screenshot', 'screenshot', 'screen_shot',
  'screen_capture', 'verification', 'test_evidence', 'internal']);

function manifestEntry(row) {
  return JSON.stringify([row.id, row.filename, row.size, row.sha256 || row.evidenceMeta?.sha256 || '']);
}

function currentGroup(items, taskId, attachmentId) {
  // Group conversation deliveries by evidence_meta.identifier.
  // Round numbers restart within each delivery batch.
  // Selecting the global maximum round could select an older rejected batch.
  // Choose the identifier group with the newest created_at; legacy ungrouped data keeps the latest file per name.
  const isEvidence = row => [row?.evidenceMeta?.kind, row?.evidenceMeta?.type,
    row?.evidenceMeta?.category, row?.category]
    .some(tag => EVIDENCE.has(String(tag || '').toLowerCase().replace(/[\s-]+/g, '_')));
  const stamp = row => Number(row.createdAt || row.created_at || row.updatedAt) ||
    Date.parse(row.createdAt || row.created_at || row.updatedAt || '') || 0;
  const valid = [];
  for (const row of Array.isArray(items) ? items : []) {
    if (!row || !['output', 'supporting'].includes(String(row.role || '').toLowerCase())) continue;
    if (taskId && row.taskId && row.taskId !== taskId) throw Error('成果不属于当前任务');
    if (isEvidence(row)) continue;
    if (row.evidenceMeta?.verification?.state === 'failed') throw Error('成果尚未通过文件校验，请等待修复后重试');
    const filename = outputCache.safeName(row.filename || row.name || row.path);
    const match = String(row.url || '').match(/^\/(?:api\/v1\/)?attachments\/([^/?#]+)\?[^#]+$/);
    if (!filename || !row.id) continue;
    if (!match) throw Error('成果地址无效');
    let urlId;
    try { urlId = decodeURIComponent(match[1]); } catch (_) { continue; }
    if (urlId !== String(row.id)) throw Error('成果下载标识不匹配');
    valid.push({ ...row, filename });
  }
  const groups = new Map();
  for (const row of valid) {
    const id = String(row.evidenceMeta?.identifier || '');
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  const selected = attachmentId && valid.find(row => row.id === attachmentId);
  if (attachmentId && !selected) throw Error('这份成果已更新或暂无查看权限，请刷新后重试');
  let members;
  if (selected) {
    const identifier = selected.evidenceMeta?.identifier || '';
    const round = Number(selected.evidenceMeta?.round) || 0;
    members = groups.get(String(identifier)).filter(row => (row.sourceRef || '') === (selected.sourceRef || '') &&
      (Number(row.evidenceMeta?.round || 0) === round || (!row.evidenceMeta?.round &&
        (row.role === 'supporting' || row.evidenceMeta?.category === 'supporting'))));
    // Without a delivery marker, duplicate names cannot identify sibling versions.
    if (!identifier && !selected.sourceRef && !round &&
        new Set(members.map(row => row.filename.toLowerCase())).size < members.length) members = [selected];
  } else {
    let best = null;
    for (const [id, batch] of groups) {
      if (!id) continue;
      const newest = Math.max(...batch.map(stamp));
      if (!best || newest > best.newest) best = { batch, newest };
    }
    members = best?.batch || groups.get('') || [];
  }
  const latest = new Map();
  for (const row of members) {
    const key = row.filename.toLowerCase();
    if (!latest.has(key) || stamp(row) >= stamp(latest.get(key))) latest.set(key, row);
  }
  if (selected) latest.set(selected.filename.toLowerCase(), selected);
  if (latest.size > 200) throw Error('成果文件过多，无法完整保存');
  return { batch: [...latest.values()], authorizedFiles: new Set(valid.map(manifestEntry)) };
}

const FILE_LIMIT = 64 * 1024 * 1024, TOTAL_LIMIT = 128 * 1024 * 1024;
const cacheAccess = require('./task-attachment-access.cjs');
const versions = require('../conversation/runtime-artifacts.cjs');

function safeCacheName(value) {
  // Apply shared output-name constraints to relative path segments across platforms.
  return outputCache.safeName(String(value || ''));
}

async function ensureDirectory(root, relative = '') {
  const anchor = path.resolve(root);
  const chain = [anchor];
  for (const piece of String(relative || '').split('/').filter(Boolean)) {
    chain.push(path.join(chain[chain.length - 1], piece));
  }
  for (const folder of chain) {
    const stat = await fsp.lstat(folder).catch(error => {
      if (error.code === 'ENOENT') return null; throw error;
    });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
      throw Error('成果缓存目录包含不安全的链接');
    }
    if (!stat) {
      try { await fsp.mkdir(folder, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST' || !(await fsp.lstat(folder)).isDirectory()) throw error; }
    }
  }
  return chain[chain.length - 1];
}

async function checksum(target, expectedSize) {
  const file = await fsp.open(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const initial = await file.stat({ bigint: true });
    if (!initial.isFile() || initial.nlink !== 1n || Number(initial.size) !== expectedSize) throw Error('成果文件已变化');
    const digest = crypto.createHash('sha256');
    let count = 0;
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      count += chunk.length;
      if (count > expectedSize) throw Error('成果文件已变化');
      digest.update(chunk);
    }
    const stat = await fsp.lstat(target, { bigint: true });
    if (count !== expectedSize || !versions.same(versions.stamp(initial), versions.stamp(stat))) throw Error('成果文件已变化');
    return { stat, sha256: digest.digest('hex') };
  } finally { await file.close(); }
}

function create({ app, identityOf, sessionOf, fetch = fetchWithDeviceAuthRetry,
  ownerOf = app => require('../device-auth').localOwner(app) } = {}) {
  async function resolveScope(ref, taskId) {
    const handle = sessionOf ? sessionOf(String(ref || '')) : null;
    const cwd = handle && typeof handle.cwd === 'string' ? handle.cwd : '';
    const history = handle?.localReplica === true && handle.readOnly === true;
    function checkHistoryTask() {
      const ids = handle.snapshot?.()?.historyOutputTaskIds;
      if (!Array.isArray(ids) || !ids.includes(taskId)) throw Error('成果不属于当前本机历史会话');
    }
    if (history) checkHistoryTask();
    else if (!cwd) throw Error('会话已结束或属于云端环境，请刷新会话后重试');
    let real = '';
    try { if (!history) real = fs.realpathSync(cwd); } catch (_) { throw Error('会话工作区不可用'); }
    const resolved = identityOf ? await identityOf(app) : null;
    if (!resolved?.hub || !resolved.session) throw Error('请先连接 SoduWork 服务并登录');
    const identity = { ...resolved }, owner = await ownerOf(app);
    const assertCurrent = async () => {
      if (sessionOf(String(ref)) !== handle || (handle.cwd || '') !== cwd) throw Error('会话已变化，请重新打开成果');
      const current = await identityOf(app);
      if (!owner || (!history && handle.deliveryOwner !== owner) || await ownerOf(app) !== owner ||
          !current?.session || current.hub !== identity.hub || current.clientId !== identity.clientId) {
        throw Error('账号或服务已变化，请重新打开原会话');
      }
      if (sessionOf(String(ref)) !== handle || (handle.cwd || '') !== cwd) throw Error('会话已变化，请重新打开成果');
      if (history) checkHistoryTask();
      // Same-account renewal may happen while a large batch is downloading.
      identity.session = current.session;
    };
    await assertCurrent();
    return { cwd: real, identity, owner, handle, history, assertCurrent };
  }

  async function listAttachments(identity, taskId) {
    const base = String(identity.hub).replace(/\/+$/, '');
    const response = await fetch(identity,
      base + '/api/v1/tasks/' + encodeURIComponent(taskId) + '/attachments',
      { redirect: 'error', signal: AbortSignal.timeout(30000) });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw Object.assign(Error('交付物暂时不可用（HTTP ' + response.status + '）'), { status: response.status });
    if (!Array.isArray(data)) throw Error('交付回执格式无效');
    return data;
  }

  const historyLists = new WeakMap(), historyRefreshes = new Map();
  async function requirementDeliveryReceipts(ref, taskId) {
    const handle = sessionOf?.(String(ref || ''));
    if (!handle?.requirementPreview || !handle.requirementPreview.taskIds.includes(taskId))
      throw Error('请从当前账号已打开的需求会话中查看交付回执');
    const scope = await resolveScope(ref, taskId);
    const { identity, owner, history, assertCurrent } = scope;
    if (!history || scope.handle !== handle) throw Error('会话已变化，请重新打开交付记录');
    let active = historyLists.get(handle);
    if (!active) { active = new Map(); historyLists.set(handle, active); }
    const previous = active.get(taskId);
    if (previous && previous !== true) {
      const rows = await previous;
      await assertCurrent();
      return rows;
    }
    const index = require('../conversation/requirement-delivery-index.cjs');
    const read = () => index.read(app, identity.hub, owner, handle.sessionId);
    const local = read();
    if (previous === true && local.indexedTaskIds.includes(taskId)) return local.tasks[taskId];
    // Different preview handles can share one disk index. A slow older list
    // may complete after a later list has already added or removed receipts.
    const key = JSON.stringify([identity.hub.replace(/\/+$/, ''), owner, handle.sessionId, taskId]);
    let refresh = historyRefreshes.get(key);
    if (!refresh) {
      refresh = { sequence: 0, inFlight: 0, applied: 0, rows: [] };
      historyRefreshes.set(key, refresh);
    }
    const sequence = ++refresh.sequence;
    refresh.inFlight++;
    const pending = (async () => {
      try {
        const rows = await listAttachments(identity, taskId);
        await assertCurrent();
        if (sequence < refresh.applied) {
          const latest = read();
          return latest.indexedTaskIds.includes(taskId) ? latest.tasks[taskId] : refresh.rows;
        }
        const saved = index.save(app, identity.hub, owner, handle.sessionId, taskId, rows, true, local.tasks[taskId]);
        refresh.applied = sequence;
        refresh.rows = saved;
        return saved;
      } finally {
        if (--refresh.inFlight === 0) historyRefreshes.delete(key);
      }
    })();
    active.set(taskId, pending);
    try {
      const rows = await pending;
      active.set(taskId, true);
      return rows;
    } catch (error) {
      active.delete(taskId);
      throw error;
    }
  }

  async function downloadOne(identity, row, target, assertCurrent, checkPath) {
    await assertCurrent();
    const expected = Number(row.size);
    const base = String(identity.hub).replace(/\/+$/, '');
    const suffix = row.url.startsWith('/api/v1/') ? row.url : '/api/v1' + row.url;
    const response = await fetch(identity,
      base + suffix, { redirect: 'error', signal: AbortSignal.timeout(120000) });
    if (!response.ok || !response.body) {
      await response.body?.cancel?.().catch(() => {});
      throw Error('成果下载失败');
    }
    const temporary = target + '.' + crypto.randomUUID() + '.tmp';
    let stream = null, count = 0, complete = false;
    const digester = crypto.createHash('sha256');
    const advertised = String(row.sha256 || row.evidenceMeta?.sha256 || '').toLowerCase();
    try {
      await assertCurrent();
      const declared = response.headers?.get('content-length');
      if (declared !== null && declared !== undefined && Number(declared) !== expected) {
        throw Error('成果大小校验失败');
      }
      stream = await fsp.open(temporary, 'wx', 0o600);
      for await (const chunk of response.body) {
        count += chunk.byteLength;
        if (count > expected || count > FILE_LIMIT) throw Error('成果超出本地保存限制');
        digester.update(chunk);
        await stream.writeFile(chunk);
      }
      const actual = digester.digest('hex');
      if (count !== expected) throw Error('成果大小校验失败');
      if (advertised && actual !== advertised) throw Error('成果完整性校验失败');
      await stream.close(); stream = null;
      await assertCurrent();
      await require('../verified-file-replace.cjs').replaceFile(temporary, target, {
        expected: { size: count, sha256: actual }, check: assertCurrent,
        checkPath,
      });
      complete = true;
      return actual;
    } finally {
      await stream?.close().catch(() => {});
      if (!complete) await response.body?.cancel?.().catch(() => {});
      await fsp.unlink(temporary).catch(() => {});
    }
  }

  async function materializeBatch({ ref, taskId, attachmentId, previewOnly = false } = {}) {
    if (!ref || !taskId) throw Error('这份成果缺少任务归属，请刷新会话后重试');
    if (!/^[A-Za-z0-9-]{1,64}$/.test(String(taskId))) throw Error('任务标识无效，请刷新会话后重试');
    if (attachmentId != null && (typeof attachmentId !== 'string' || !attachmentId || attachmentId.length > 512))
      throw Error('成果标识无效，请刷新会话后重试');
    const { cwd, identity, owner, handle, history, assertCurrent } = await resolveScope(ref, taskId);
    if (history && (!attachmentId || !handle.sessionId)) throw Error('请从当前历史会话选择已交付的成果');
    let batch;
    try {
      const rows = await listAttachments(identity, taskId);
      const published = history ? rows.filter(row => row?.evidenceMeta?.conversationId === handle.sessionId &&
        row.evidenceMeta.identifier) : rows;
      const group = currentGroup(published, taskId, attachmentId);
      cacheAccess.revoke(handle, taskId, group.authorizedFiles);
      batch = group.batch;
    } catch (error) {
      cacheAccess.revoke(handle, taskId);
      throw error;
    }
    const attachments = previewOnly ? batch.filter(outputCache.canPreview) : batch;
    await assertCurrent();
    if (!attachments.length) throw Error('这份成果暂无可保存的文件');
    let total = 0;
    for (const row of attachments) {
      const expected = Number(row.size);
      if (!Number.isSafeInteger(expected) || expected < 0 || expected > FILE_LIMIT ||
          total + expected > TOTAL_LIMIT) throw Error('成果超出本地保存限制');
      total += expected;
    }
    const userData = fs.realpathSync(app.getPath('userData'));
    // Hash the authorized manifest, including supporting files, so two same-named
    // pages from different rounds can stay open with their own relative assets.
    const manifest = attachmentId && batch.map(manifestEntry).sort();
    const destination = cacheAccess.directory(app, owner, identity.hub, handle.sessionId || ref, taskId, manifest);
    const root = await ensureDirectory(userData, path.relative(app.getPath('userData'), destination).split(path.sep).join('/'));
    const artifacts = [], stamps = new Map();
    for (const row of attachments) {
      await assertCurrent();
      const relative = safeCacheName(row.filename || row.name || row.path || '');
      if (!relative) continue;
      const target = path.join(root, ...relative.split('/'));
      await ensureDirectory(root, path.posix.dirname(relative) === '.' ? '' : path.posix.dirname(relative));
      const stat = await fsp.lstat(target).catch(error => {
        if (error.code === 'ENOENT') return null; throw error;
      });
      if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw Error('成果缓存包含不安全的链接');
      const advertised = String(row.sha256 || row.evidenceMeta?.sha256 || '').toLowerCase();
      if (advertised && !/^[a-f0-9]{64}$/i.test(advertised)) throw Error('成果校验摘要无效');
      // Reuse cached names only when both size and declared digest match the current batch.
      // Otherwise download and verify before replacement; failed downloads must not expose old bytes as new output.
      const expected = Number(row.size);
      let verified = stat && stat.size === expected && advertised ? await checksum(target, expected) : null;
      if (!verified || verified.sha256 !== advertised) {
        const downloaded = await downloadOne(identity, row, target, assertCurrent, () => ensureDirectory(userData,
          path.relative(userData, path.dirname(target)).split(path.sep).join('/')));
        verified = await checksum(target, expected);
        if (verified.sha256 !== downloaded) throw Error('成果完整性校验失败');
      }
      const final = verified.stat;
      stamps.set(target, versions.stamp(final));
      const kind = deliveryContract._kindOf(relative) || 'file';
      const category = String(row.evidenceMeta?.category || row.category || '').toLowerCase();
      artifacts.push({
        path: target, relative, name: path.basename(relative), size: Number(final.size),
        at: Math.round(mtimeMs(final)), sha256: verified.sha256, kind, changedInTurn: true,
        primary: row.role !== 'supporting' && !['supporting', 'internal', 'evidence'].includes(category),
        role: row.role || 'output', taskId, attachmentId: row.id,
        remoteMaterialized: true, round: Math.max(0, Number(row.evidenceMeta?.round) || 0),
      });
    }
    await assertCurrent();
    if (!artifacts.length) throw Error('成果未能保存到本地，请重试');
    cacheAccess.publish(handle, ref, taskId, root, stamps, assertCurrent, attachmentId ? attachments.map(manifestEntry) : null);
    return { ok: true, cwd, taskId, artifacts };
  }

  // A renderer can request the same batch through an automatic preview and a
  // manual file action. Serialize writes and grant publication for that handle.
  const pending = new WeakMap();
  function materialize(request = {}) {
    const { ref, taskId, attachmentId, previewOnly = false } = request;
    const handle = sessionOf?.(String(ref || ''));
    if (!handle) return materializeBatch(request);
    let tasks = pending.get(handle);
    if (!tasks) { tasks = new Map(); pending.set(handle, tasks); }
    const previous = tasks.get(taskId);
    if (previous?.ref === ref && previous?.attachmentId === attachmentId && previous?.previewOnly === previewOnly) return previous.promise;
    const job = { ref, attachmentId, previewOnly };
    job.promise = (previous?.promise.catch(() => {}) || Promise.resolve()).then(() => {
      if (sessionOf(String(ref || '')) !== handle) throw Error('会话已变化，请重新打开成果');
      return materializeBatch(request);
    }).finally(() => { if (tasks.get(taskId) === job) tasks.delete(taskId); });
    tasks.set(taskId, job);
    return job.promise;
  }
  return { materialize, requirementDeliveryReceipts };
}

function install({ app, ipcMain, identityOf, sessionOf, ownerOf }) {
  const controller = create({ app, identityOf, sessionOf, ownerOf });
  ipcMain.handle('attachment-materialize', async (event, payload) => {
    try {
      if (!require('../access-control/preferences').isTrusted(event)) {
        throw Error('请在 SoduWork 工作区中打开成果');
      }
      return await controller.materialize(payload || {});
    } catch (error) {
      return { ok: false, reason: String(error && error.message || error) };
    }
  });
  ipcMain.handle('requirement-delivery-receipts', async (event, ref, taskId) => {
    try {
      if (!require('../access-control/preferences').isTrusted(event)) throw Error('请在 SoduWork 工作区中查看交付记录');
      return { ok: true, rows: await controller.requirementDeliveryReceipts(ref, taskId) };
    } catch (error) { return { ok: false, reason: String(error.message || error), status: error.status }; }
  });
  return controller;
}

module.exports = { create, install, CACHE_DIR: cacheAccess.CACHE_DIR, safeCacheName };
