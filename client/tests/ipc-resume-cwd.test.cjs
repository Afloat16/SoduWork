'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const workspaces = require('../main/pi-session/resume-cwd');
const rules = require('../main/access-control/policy');
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-workspace-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, original = path.join(root, 'project');
  fs.mkdirSync(original);
  return { app, root, original };
}
test('a stable workspace record survives an atomic rewrite without treating a disappearing record as absent', t => {
  const { app, root, original } = fixture(t), prior = workspaces.write(app, 'chat', workspaces.capture(original), null);
  const dir = path.join(root, 'conversation-workspaces'), file = path.join(dir, fs.readdirSync(dir)[0]);
  const open = fs.openSync;
  let mutation = null;
  t.mock.method(fs, 'openSync', (target, ...args) => {
    if (target === file && mutation) { const change = mutation; mutation = null; change(); }
    return open(target, ...args);
  });
  fs.copyFileSync(file, file + '.new');
  mutation = () => fs.renameSync(file + '.new', file);
  assert.deepEqual(workspaces.read(app, 'chat'), prior);
  mutation = () => fs.renameSync(file, file + '.moved');
  assert.throws(() => workspaces.read(app, 'chat'), { code: 'WORKSPACE_RECORD_UNAVAILABLE' });
  assert.equal(workspaces.read(app, 'new'), null);
});
test('invalid, linked and unreadable bindings give distinct local diagnostics and never adopt the archive path', async t => {
  const { app, root, original } = fixture(t);
  workspaces.write(app, 'chat', workspaces.capture(original), null);
  const dir = path.join(root, 'conversation-workspaces'), file = path.join(dir, fs.readdirSync(dir)[0]);
  const refuse = async reason => assert.rejects(workspaces.resolve(app, 'chat', original, {
    fallback: assert.fail, choose: assert.fail, confirmReplacement: assert.fail }), e =>
    e.code === 'WORKSPACE_RECORD_UNAVAILABLE' && reason.test(e.message) && !e.message.includes(root));
  const originalBytes = fs.readFileSync(file);
  for (const damaged of [Buffer.from('{'), Buffer.from('{}'), Buffer.from([0xff, 0xfe, 0x7b])]) {
    fs.writeFileSync(file, damaged); await refuse(/格式无效/);
    assert.deepEqual(fs.readFileSync(file), damaged);
  }
  fs.writeFileSync(file, originalBytes);
  const safeDir = path.join(root, 'untouched');
  fs.renameSync(dir, safeDir); fs.symlinkSync(safeDir, dir, 'junction');
  await refuse(/安全读取/);
  fs.unlinkSync(dir); fs.renameSync(safeDir, dir);
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (target, ...args) => {
    if (target === file) throw Object.assign(Error('Access denied: ' + target), { code: 'EACCES' });
    return open(target, ...args);
  });
  await refuse(/读取权限/);
});
test('same-parent rename finds the original when a replacement occupies the old path', async t => {
  const { app, root, original } = fixture(t), moved = path.join(root, 'moved');
  const active = workspaces.write(app, 'chat', workspaces.capture(original), null);
  const policy = rules.create('readonly', original);
  fs.renameSync(original, moved);
  fs.mkdirSync(original);
  assert.throws(() => workspaces.check(active), { code: 'WORKSPACE_RELOCATION_REQUIRED' });
  const next = await workspaces.resolve(app, 'chat', original, { choose: assert.fail });
  assert.equal(next.identity, active.identity);
  assert.equal(next.cwd, moved);
  assert.equal(workspaces.at(next, original), false);
  assert.deepEqual(workspaces.rebasePolicy(policy, next), { ...policy, workspaceRoot: moved, revision: 2 });
  assert.equal((await workspaces.resolve(app, 'chat', original)).cwd, moved);
});
test('resuming with a managed workspace record still requires the original directory identity', async t => {
  const { app, root, original } = fixture(t);
  const binding = await workspaces.resolve(app, 'chat', original);
  const records = path.join(root, 'conversation-workspaces');
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, options) => {
    const stat = lstat(file, options);
    if (path.dirname(file) === records && stat.isFile()) stat.size += options?.bigint ? 4096n : 4096;
    return stat;
  });
  const resumed = await workspaces.resolve(app, 'chat', original);
  assert.deepEqual(resumed, binding);
  workspaces.check(resumed, original);

  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.renameSync(original, path.join(elsewhere, 'project'));
  fs.mkdirSync(original);
  assert.throws(() => workspaces.check(resumed, original), { code: 'WORKSPACE_RELOCATION_REQUIRED' });
  await assert.rejects(workspaces.resolve(app, 'chat', original), { code: 'WORKSPACE_RELOCATION_REQUIRED' });
});
test('macOS resumes its own scratch allocation after a device renumber without prompting', async t => {
  const { app, root } = fixture(t);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const workRoot = path.join(root, 'workspaces'), scratchRef = 'chat-retained-abcd';
  const cwd = path.join(workRoot, 'temp', scratchRef);
  fs.mkdirSync(cwd, { recursive: true });
  const binding = { ...workspaces.capture(cwd), scratchRef };
  workspaces.write(app, 'chat', binding, null);
  const dir = path.join(root, 'conversation-workspaces'), file = path.join(dir, fs.readdirSync(dir)[0]);
  const [dev, ino, birth] = binding.identity.split(':').map(BigInt);
  const oldDevice = dev + 1n;
  const prior = { ...binding, identity: [oldDevice, ino, birth].join(':') };
  fs.writeFileSync(file, JSON.stringify(prior));
  const options = { workRoot, choose: assert.fail, confirmReplacement: assert.fail };
  await assert.rejects(workspaces.resolve(app, 'chat', cwd, { ...options,
    validate: () => { throw Error('account changed'); } }), /account changed/);
  assert.deepEqual(workspaces.read(app, 'chat'), prior);
  assert.deepEqual(await workspaces.resolve(app, 'chat', cwd, options), binding);
  assert.deepEqual(workspaces.read(app, 'chat'), binding);
  workspaces.check(binding, cwd);
  assert.equal(workspaces.ownsScratch(binding, workRoot, cwd), true);

  for (const [record, archive, configuredRoot] of [
    [{ ...prior, identity: [oldDevice, ino + 1n, birth].join(':') }, cwd, workRoot],
    [{ ...prior, identity: [oldDevice, ino, birth + 1n].join(':') }, cwd, workRoot],
    [{ ...prior, scratchRef: undefined }, cwd, workRoot],
    [{ ...prior, scratchRef: 'chat-other-abcd' }, cwd, workRoot],
    [prior, cwd, root],
    [prior, root, workRoot],
  ]) {
    fs.writeFileSync(file, JSON.stringify(record));
    await assert.rejects(workspaces.resolve(app, 'chat', archive, { workRoot: configuredRoot }),
      { code: 'WORKSPACE_RELOCATION_REQUIRED' });
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(record));
  }
});
test('manual relocation verifies the selected directory and awaiting it cannot bypass the account guard', async t => {
  const { app, root, original } = fixture(t), container = path.join(root, 'elsewhere'), moved = path.join(container, 'project');
  fs.mkdirSync(container);
  const active = workspaces.write(app, 'chat', workspaces.capture(original), null);
  fs.renameSync(original, moved);
  await assert.rejects(workspaces.resolve(app, 'chat', original, { fallback: assert.fail }), /来源电脑/);
  await assert.rejects(workspaces.resolve(app, 'chat', original, { choose: () => false, validate: assert.fail }),
    { code: 'WORKSPACE_RELOCATION_CANCELLED' });
  await assert.rejects(workspaces.resolve(app, 'chat', original, { choose: () => container }), /身份不符/);
  await assert.rejects(workspaces.resolve(app, 'chat', original, { choose: () => moved,
    validate: () => { throw Error('account changed'); } }), /account changed/);
  assert.deepEqual(workspaces.read(app, 'chat'), active);
  const next = await workspaces.resolve(app, 'chat', original, { choose: () => moved });
  assert.equal(next.cwd, moved);
});
test('replacing a verified workspace requires fresh consent and drops old aliases, grants and elevation', async t => {
  const { app, root, original } = fixture(t);
  const otherParent = path.join(root, 'different-location'), selected = path.join(root, 'new-workspace');
  fs.mkdirSync(otherParent); fs.mkdirSync(selected);
  const prior = workspaces.write(app, 'chat', workspaces.capture(original), null);
  const actor = require('./helpers/platform-session-fixture.cjs').identity();
  const permissions = require('../main/access-control/conversation-grants.cjs');
  const grants = permissions.create(app, actor, 'chat', original);
  const key = 'a'.repeat(64);
  grants.remember(key, {action: 'write', revision: 1});
  fs.renameSync(original, path.join(otherParent, 'old'));
  fs.mkdirSync(original);
  const full = rules.create('full', original), choose = () => selected;
  await assert.rejects(workspaces.resolve(app, 'chat', original, { choose: () => original,
    confirmReplacement: assert.fail }), /占用/);
  await assert.rejects(workspaces.resolve(app, 'chat', original, { choose,
    confirmReplacement: () => false }), { code: 'WORKSPACE_RELOCATION_CANCELLED' });
  await assert.rejects(workspaces.resolve(app, 'chat', original, { choose,
    confirmReplacement: () => true, validate: () => { throw Error('account changed'); } }), /account changed/);
  assert.deepEqual(workspaces.read(app, 'chat'), prior);
  assert.deepEqual(grants.load(), [key]);
  const binding = await workspaces.resolve(app, 'chat', original, { choose,
    confirmReplacement(old, next) { assert.equal(old, original); assert.equal(next, selected); return true; } });
  assert.equal(binding.cwd, selected);
  assert.equal(workspaces.matches(binding, original), false);
  assert.equal(workspaces.rebasePolicy(full, binding).mode, 'standard');
  assert.deepEqual(grants.load(), []);
  assert.equal(workspaces.rebasePolicy(rules.create('full', selected), binding).mode, 'full');
  assert.deepEqual(await workspaces.resolve(app, 'chat', original), binding);
  const resume = {id:'chat', path:'old-job', adapterId:'qwen', cwd:original};
  const receipt = policy => async () => ({ok:true, data:{ok:true, ref:'old-job', cli:'qwen', workDir:original,
    accessPolicy:policy, deviceTransfer:{schemaVersion:1,quiescent:true}}});
  assert.equal((await workspaces.runnerPolicy(app, resume, binding, receipt(full))).mode, 'standard');
  await assert.rejects(workspaces.runnerPolicy(app, resume, binding, receipt(rules.create('full',selected))), /授权目录/);
});

test('a missing explicit legacy directory never falls back; newly chosen folders do not inherit an elevation', async t => {
  const { app, root, original } = fixture(t);
  const missing = path.join(root, 'missing');
  await assert.rejects(workspaces.resolve(app, 'old-chat', missing, { fallback: assert.fail }), /来源电脑/);
  const next = await workspaces.resolve(app, 'old-chat', missing, { choose: () => original });
  assert.equal(workspaces.matches(next, missing), false);
  assert.equal(workspaces.rebasePolicy(rules.create('full', missing), next).mode, 'standard');
  assert.equal(workspaces.rebasePolicy(rules.create('readonly', missing), next).mode, 'readonly');
});

test('Runner rotation reads the settled native job policy and rejects another or still-active job', async t => {
  const { app, root, original } = fixture(t), moved = path.join(root, 'renamed');
  workspaces.write(app, 'chat', workspaces.capture(original), null);
  const policy = rules.create('readonly', original);
  fs.renameSync(original, moved);
  const binding = await workspaces.resolve(app, 'chat', original);
  const resume = {id: 'chat', path: 'job', adapterId: 'codex', cwd: original};
  const receipt = { ok: true, ref: 'job', cli: 'codex', workDir: original,
    accessPolicy: policy, nextAccessPolicy: {}, deviceTransfer: { schemaVersion: 1, quiescent: true } };
  const rpc = data => async (method, request) => {
    assert.equal(method, 'job.session'); assert.equal(request.ref, 'job'); assert.equal(request.historyRead, true);
    return {ok: true, data};
  };
  const restored = await workspaces.runnerPolicy(app, resume, binding, rpc(receipt));
  assert.equal(restored.workspaceRoot, moved); assert.equal(restored.mode, 'readonly');
  for (const patch of [{ref: 'other'}, {cli: 'opencode'}, {workDir: root},
    {deviceTransfer: {schemaVersion: 1, quiescent: false}}]) {
    await assert.rejects(workspaces.runnerPolicy(app, resume, binding, rpc({...receipt, ...patch})));
  }
});

test('Windows path semantics keep drive boundaries and compare case-insensitive verified aliases', () => {
  // Exercise Windows path rules on every CI host. Actual NTFS identity is
  // supplied by the OS at execution time and is not simulated as proof here.
  const file = require.resolve('../main/conversation/workspace-binding.cjs');
  const original = require('node:module').createRequire(file), exported = {exports:{}};
  require('node:vm').runInNewContext(fs.readFileSync(file,'utf8'), {module:exported,
    require: name => name === 'node:path' ? path.win32 : original(name)});
  const windows = exported.exports, before = 'C:\\Projects\\Research', after = 'C:\\Projects\\Renamed';
  const binding = {cwd:after,aliases:[before, after],unverifiedAliases:[]};
  assert.equal(windows.matches(binding, 'c:\\PROJECTS\\research'), true);
  assert.equal(windows.matches(binding, 'D:\\Projects\\Research'), false);
  const policy = {schema:rules.SCHEMA,mode:'readonly',revision:3,workspaceRoot:before};
  assert.equal(windows.rebasePolicy(policy,binding).workspaceRoot, after);
  assert.equal(windows.rebasePolicy({...policy, workspaceRoot:'D:\\Projects\\Research'},binding).workspaceRoot, 'D:\\Projects\\Research');
});
