'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { directoryIdentity, statIdentity } = require('./directory-identity.cjs');
const { assertNoLinks } = require('../plugin-resources');
const metadata = require('./metadata-snapshot.cjs');
const deliveryWorkspaces = require('./delivery-workspace.cjs');

const changed = reason => Object.assign(Error(reason), { code: 'WORKSPACE_RELOCATION_REQUIRED' });
const cancelled = reason => Object.assign(Error(reason), { code: 'WORKSPACE_RELOCATION_CANCELLED' });
const unavailableRecord = reason => Object.assign(Error(reason), { code: 'WORKSPACE_RECORD_UNAVAILABLE' });
const samePath = (left, right) => Boolean(left && right && !path.relative(left, right));
function observe(cwd) {
  if (!path.isAbsolute(cwd || '')) throw changed('会话工作目录无效');
  const actual = fs.realpathSync.native(cwd);
  const identity = directoryIdentity(actual);
  if (!identity) throw changed('此文件系统无法验证目录身份，请选择支持文件标识的本地工作目录');
  return { cwd: actual, identity };
}
function available(cwd) {
  try { return observe(cwd); } catch { return null; }
}
function fileFor(app, id) {
  if (!id) throw changed('无法确定工作目录所属的会话');
  return path.join(app.getPath('userData'), 'conversation-workspaces',
    crypto.createHash('sha256').update(id).digest('hex') + '.json');
}
function read(app, id, observed) {
  const file = fileFor(app, id);
  let bytes, stat;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { ({ bytes, stat } = metadata.read(path.dirname(file), file, { maxBytes: 256 * 1024 })); break; }
    catch (error) {
      if (!attempt && error.code === 'ENOENT') return null;
      if (!attempt && error.code === 'CONVERSATION_METADATA_CHANGED') continue;
      if (['EACCES', 'EPERM'].includes(error.code))
        throw unavailableRecord('无法读取会话工作目录记录，请检查本机账号的文件读取权限后重试');
      if (['CONVERSATION_METADATA_CHANGED', 'EBUSY', 'ENOENT'].includes(error.code))
        throw unavailableRecord('会话工作目录记录在读取时变化或被占用，请重新打开会话');
      throw unavailableRecord('无法安全读取会话工作目录记录，请检查本地存储和记录文件是否为普通文件');
    }
  }
  try {
    // Windows backup and text tools can preserve JSON with a Unicode BOM.
    let encoding = 'utf-8';
    if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
    else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
    const value = JSON.parse(new TextDecoder(encoding, { fatal: true }).decode(bytes));
    if (value.version !== 1 || !path.isAbsolute(value.cwd) || typeof value.identity !== 'string' ||
        (value.scratchRef !== undefined && typeof value.scratchRef !== 'string') ||
        (value.deliveryWorkspaceKey !== undefined && !deliveryWorkspaces.validKey(value.deliveryWorkspaceKey)) ||
        (value.replaced !== undefined && typeof value.replaced !== 'boolean') ||
        !Array.isArray(value.aliases) || !Array.isArray(value.unverifiedAliases) ||
        ![...value.aliases, ...value.unverifiedAliases].every(p => typeof p === 'string' && path.isAbsolute(p)))
      throw Error();
    observed?.(stat);
    return value;
  } catch {
    throw unavailableRecord('会话工作目录记录的格式无效，请从可信的本机备份恢复该记录后重试');
  }
}
function check(binding, executionCwd = binding.cwd) {
  const actual = available(executionCwd);
  if (!actual || actual.identity !== binding.identity || !samePath(actual.cwd, binding.cwd))
    throw changed('会话工作目录已移动或被替换，请重新定位工作目录后再发送');
}
function write(app, id, binding, previous) {
  check(binding);
  const current = read(app, id);
  if (JSON.stringify(binding) === JSON.stringify(current)) return current;
  if (JSON.stringify(previous) !== JSON.stringify(current)) throw changed('工作目录已变化，请重新打开会话');
  const file = fileFor(app, id), dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNoLinks(dir, file);
  // Keep the JSON extension so Windows can replace the binding atomically.
  const temporary = path.join(dir, crypto.randomUUID() + '.tmp.json');
  try {
    fs.writeFileSync(temporary, JSON.stringify(binding), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
  return binding;
}
function bindDelivery(app, id, binding, workspace) {
  deliveryWorkspaces.root(binding.cwd, workspace);
  if (!workspace || binding.deliveryWorkspaceKey !== undefined && binding.deliveryWorkspaceKey !== workspace.key)
    throw changed('已记录的会话成果目录与当前运行不一致');
  return write(app, id, { ...binding, deliveryWorkspaceKey: workspace.key }, binding);
}
function forget(app, id) {
  require('../access-control/conversation-grants.cjs').forget(app, id);
  const file = fileFor(app, id);
  assertNoLinks(app.getPath('userData'), file);
  fs.rmSync(file, { force: true });
}
function capture(cwd) {
  const actual = observe(cwd);
  return { version: 1, ...actual, aliases: [...new Set([path.resolve(cwd), actual.cwd])], unverifiedAliases: [] };
}
async function sibling(previous) {
  if (!previous.identity) return null;
  // Search only the direct parent, and only on a miss. A larger move can be
  // resolved using the system folder picker without indexing the filesystem.
  try {
    const parent = path.dirname(previous.cwd), entries = await fs.promises.opendir(parent);
    let count = 0, match = null;
    const until = Date.now() + 1500;
    for await (const entry of entries) {
      if (++count > 1024 || Date.now() > until) return null;
      if (!entry.isDirectory()) continue;
      const child = path.join(parent, entry.name);
      let identity;
      try { identity = statIdentity(await fs.promises.stat(child, {bigint: true})); } catch { continue; }
      if (identity === previous.identity) {
        if (match) return null;
        match = available(child);
      }
    }
    return match;
  } catch { return null; }
}
function remountedScratch(previous, current, archivedCwd, workRoot, recorded) {
  if (process.platform !== 'darwin' || !previous?.scratchRef || !current || !workRoot ||
      previous.replaced || previous.unverifiedAliases.length || recorded.nlink !== 1n ||
      !samePath(current.cwd, previous.cwd) || !samePath(current.cwd, archivedCwd)) return null;
  // macOS can renumber the device after a reboot. Only recover a recorded
  // scratch allocation on the profile's local volume, with the same file ID
  // and birth time. Ordinary project bindings still require the full identity.
  const suffix = /^\d+:([1-9]\d*:[1-9]\d*)$/.exec(previous.identity)?.[1];
  if (!suffix || current.identity !== recorded.dev + ':' + suffix) return null;
  const refreshed = { ...previous, identity: current.identity };
  try {
    return fs.statSync(workRoot, { bigint: true }).dev === recorded.dev &&
      ownsScratch(refreshed, workRoot, archivedCwd) ? refreshed : null;
  } catch { return null; }
}
async function resolve(app, id, archivedCwd, { workRoot, fallback, choose, confirmReplacement, validate } = {}) {
  let recorded;
  const previous = read(app, id, stat => { recorded = stat; });
  const source = previous?.cwd || archivedCwd || fallback?.();
  if (!source || !path.isAbsolute(source)) throw changed('请在来源电脑重新定位工作目录');
  const current = available(source);
  if (previous && current?.identity === previous.identity && samePath(source, current.cwd)) return previous;
  if (!previous && current) return write(app, id, capture(source), null);
  const refreshed = remountedScratch(previous, current, archivedCwd, workRoot, recorded);
  if (refreshed) {
    await validate?.();
    return write(app, id, refreshed, previous);
  }
  let next = previous && await sibling(previous);
  if (!next) {
    if (!choose) throw changed('原工作目录不可用，请在来源电脑重新定位工作目录');
    const selected = await choose(source, Boolean(previous?.identity));
    if (!selected) throw cancelled('尚未选择工作目录，会话内容已保留');
    next = observe(selected);
    if (previous && next.identity !== previous.identity) {
      if (!confirmReplacement) throw changed('所选目录与原工作目录的身份不符，请选择改名或移动后的原目录');
      const { protectedPath } = require('../access-control/policy');
      if (protectedPath(selected, false) || protectedPath(next.cwd, false))
        throw changed('所选位置是受保护的目录，请选择普通项目目录');
      const oldPaths = [...new Set([...previous.aliases, ...previous.unverifiedAliases])];
      // An archived native policy may identify a workspace by path alone. A
      // different folder at any old alias cannot disambiguate that policy.
      if (oldPaths.some(old => samePath(old, next.cwd)))
        throw changed('此路径已被其他目录占用。请选择原目录，或选择一个新路径并重新授权');
      if (!await confirmReplacement(source, next.cwd)) throw cancelled('尚未更换工作目录，会话内容已保留');
      await validate?.({ replacement: true });
      check(next);
      if (JSON.stringify(read(app, id)) !== JSON.stringify(previous)) throw changed('工作目录已变化，请重新打开会话');
      require('../access-control/conversation-grants.cjs').forget(app, id);
      return write(app, id, { version: 1, ...next, replaced: true,
        ...(previous.deliveryWorkspaceKey ? { deliveryWorkspaceKey: previous.deliveryWorkspaceKey } : {}),
        aliases: [next.cwd], unverifiedAliases: oldPaths }, previous);
    }
  }
  await validate?.();
  const aliases = [...new Set([...(previous?.aliases || []), next.cwd])];
  const unverifiedAliases = previous?.unverifiedAliases || [...new Set([
    path.resolve(source), require('../access-control/policy').canonical(source)])];
  return write(app, id, {version: 1, ...next, ...(previous?.replaced ? {replaced: true} : {}),
    ...(previous?.deliveryWorkspaceKey ? { deliveryWorkspaceKey: previous.deliveryWorkspaceKey } : {}), aliases, unverifiedAliases}, previous);
}
function matches(binding, old) {
  return Boolean(binding && path.isAbsolute(old || '') &&
    binding.aliases.some(alias => samePath(alias, old)) &&
    !binding.unverifiedAliases.some(alias => samePath(alias, old)));
}
function rebasePolicy(policy, binding) {
  if (!binding || !policy) return policy;
  if (binding.unverifiedAliases.some(alias => samePath(alias, policy.workspaceRoot))) {
    return { ...policy, mode: policy.mode === 'readonly' ? 'readonly' : 'standard',
      revision: policy.revision + 1, workspaceRoot: binding.cwd };
  }
  if (matches(binding, policy.workspaceRoot) && !samePath(policy.workspaceRoot, binding.cwd))
    return { ...policy, workspaceRoot: binding.cwd, revision: policy.revision + 1 };
  return policy;
}
function at(binding, cwd) {
  const actual = available(cwd);
  return Boolean(actual && actual.identity === binding.identity && samePath(actual.cwd, binding.cwd));
}
function ownsScratch(binding, workRoot, cwd, root = binding?.cwd) {
  if (!binding?.scratchRef || !workRoot || !samePath(root, binding.cwd) || !at(binding, cwd)) return false;
  try {
    return require('./device-history-artifacts.cjs').isScratchDirectory(workRoot, cwd, binding.cwd, binding.scratchRef);
  } catch { return false; }
}
// Prebuilt work forms used UUID allocations before a runtime ref existed.
// This verifies their original directory for capture only; it grants no policy.
function ownsBoundScratch(binding, workRoot, cwd, root) {
  if (!binding || binding.scratchRef || binding.deliveryWorkspaceKey || binding.replaced || binding.unverifiedAliases.length ||
      !/^chat-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(path.basename(binding.cwd))) return false;
  return ownsScratch({ ...binding, scratchRef: path.basename(binding.cwd) }, workRoot, cwd, root);
}
function recoverScratch(app, row, workRoot, receipt, originAdapter) {
  if (!workRoot || !receipt?.firstTurnAt || !originAdapter) return;
  let recorded;
  const binding = read(app, row.id, stat => { recorded = stat; });
  if (!binding || binding.scratchRef || binding.replaced || binding.unverifiedAliases.length || recorded.nlink !== 1n) return;
  const artifacts = require('./device-history-artifacts.cjs');
  const window = artifacts.allocation(row, workRoot, receipt), firstTurn = artifacts.epoch(receipt.firstTurnAt);
  // Runner timestamps its user event to the second. It can precede a fractional dispatch start.
  if (!window || !firstTurn || firstTurn > window.end) return;
  // A binding first observed after the original run could describe a replacement at the same path.
  if (Number(recorded.ctimeNs) / 1e6 > firstTurn || Number(recorded.mtimeNs) / 1e6 > firstTurn) return;
  if (originAdapter !== 'pi' && require('../agent-runtime/runner-adapter')
    .runnerRefForDispatch('chat:' + receipt.taskId + ':' + originAdapter) !== row.id) return;
  const owned = { ...binding, scratchRef: receipt.taskId };
  const verified = ownsScratch(owned, workRoot, row.cwd) ? owned :
    remountedScratch(owned, available(row.cwd), row.cwd, workRoot, recorded);
  if (verified) write(app, row.id, verified, binding);
}
async function runnerPolicy(app, resume, binding, rpc = require('../runner-runtime').rpc) {
  const segments = require('./runtime-segments');
  const record = segments.read(app, resume.id);
  const ref = record?.active.path || resume.path || resume.id;
  const reply = await rpc('job.session', { ref, historyRead: true, since: 0, limit: 1 }, 5000);
  const data = reply?.data;
  if (!reply?.ok || !data?.ok || data.ref !== ref || data.cli !== resume.adapterId ||
      !samePath(data.workDir, resume.cwd) || data.deviceTransfer?.schemaVersion !== 1 ||
      data.deviceTransfer.quiescent !== true)
    throw changed('原执行段尚未确认结束，请先停止执行或恢复原目录');
  const rules = require('../access-control/policy');
  const value = [data.nextAccessPolicy, data.accessPolicy, record?.accessPolicy].find(policy => policy?.schema);
  if (value && binding.replaced && binding.unverifiedAliases.some(old => samePath(old, data.workDir)) &&
      !binding.unverifiedAliases.some(old => samePath(old, value.workspaceRoot)))
    throw changed('原执行段的授权目录与原工作目录不符，请重新确认权限');
  // Historic CLI permission modes do not carry a portable elevation receipt.
  return value ? rules.normalize(rebasePolicy(value, binding), binding.cwd)
    : rules.create('readonly', binding.cwd);
}
async function pick(window, cwd, known) {
  const options = { title: known ? '选择改名或移动后的原工作目录' : '重新定位工作目录（需重新授权）',
    message: '原工作目录不可用：' + cwd, defaultPath: path.dirname(cwd), properties: ['openDirectory'] };
  const { dialog } = require('electron');
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
  return !result.canceled && result.filePaths?.[0];
}
async function confirmReplacement(window, old, selected) {
  const options = { type: 'warning', title: '更换本会话的工作目录', message: '所选位置是另一个目录。',
    detail: '原位置：' + old + '\n新位置：' + selected + '\n继续后，在新目录中使用只读或标准权限。原目录的完全访问和具体操作授权将失效。',
    buttons: ['取消', '更换目录并重新授权'], defaultId: 0, cancelId: 0, noLink: true };
  const { dialog } = require('electron');
  const answer = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
  return answer.response === 1;
}
module.exports = { forget, capture, check, write, read, bindDelivery, resolve, matches, rebasePolicy, pick, confirmReplacement,
  samePath, at, ownsScratch, ownsBoundScratch, recoverScratch, runnerPolicy };
