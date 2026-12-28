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
function simulateRemount(app, id, cwd, recordedRef) {
  const binding = workspaces.write(app, id, { ...workspaces.capture(cwd),
    ...(recordedRef ? { [recordedRef]: path.basename(cwd) } : {}) }, null);
  const dir = path.join(app.getPath('userData'), 'conversation-workspaces'), record = path.join(dir, fs.readdirSync(dir)[0]);
  const [dev, ino, time] = binding.identity.split(':').map(BigInt);
  const prior = { ...binding, identity: [dev + 1n, ino, time].join(':') };
  fs.writeFileSync(record, JSON.stringify(prior));
  return { binding, prior, record };
}
function piAutomation(t, { recordedRef = false, offset = 0, form = false } = {}) {
  const { app, root } = fixture(t);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const id = 'pi-legacy', workRoot = path.join(root, 'workspaces'), pending = path.join(workRoot, 'temp', 'pending');
  fs.mkdirSync(pending, { recursive: true });
  const birth = Number(fs.statSync(pending, { bigint: true }).birthtimeNs / 1000000n);
  const cwd = path.join(workRoot, 'temp', form ? 'chat-' + require('node:crypto').randomUUID() : 'chat-' + (birth + offset).toString(36) + '-abcd');
  fs.renameSync(pending, cwd);
  const file = path.join(root, 'pi-agent', 'sessions', 'original', id + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = { type: 'session', id, cwd, timestamp: new Date(birth + 86).toISOString() };
  const turn = { type: 'message', message: { role: 'user', submissionId: 'automation-original' } };
  const archive = (...entries) => fs.writeFileSync(file, entries.map(entry => JSON.stringify(entry) + '\n').join(''));
  archive(header, { type: 'custom', customType: 'soduwork.access.policy' }, turn);
  const identity = require('./helpers/platform-session-fixture.cjs').identity();
  const actor = require('../main/conversation/history-access').actor(app, identity);
  const row = { id, cwd, path: file, adapterId: 'pi', ref: 'later-open', localReplica: true,
    creator: { account: 'one', hub: identity.hub } };
  const { binding, prior, record } = simulateRemount(app, id, cwd, recordedRef);
  const memory = path.join(root, 'session-memory-bindings', path.basename(record));
  fs.mkdirSync(path.dirname(memory));
  fs.writeFileSync(memory, JSON.stringify({ ids: [], historyProtection: 'account', hub: identity.hub, owner: actor.owner }));
  const automation = { row, actor, session: { indexedHistoryRow: async () => ({ ...row }) } };
  const open = options => workspaces.resolve(app, id, cwd, { workRoot, localArchive: automation, validate() {}, ...options });
  return { app, id, workRoot, cwd, file, record, memory, row, automation, birth, binding, prior, header, turn, archive, open };
}
function appEditEntries(cwd) {
  const draft = path.join(cwd, 'jiyong-development', 'gallery-' + require('node:crypto').randomUUID(), 'soduwork-plugin-draft.json');
  const policy = { type: 'custom', customType: 'soduwork.access.policy',
    data: rules.create('standard', cwd) };
  const selection = { type: 'custom', customType: 'soduwork.plugin.selection',
    data: { schemaVersion: 1, pluginIds: ['local:app-developer'] } };
  const addendum = '--session ' + path.basename(cwd) + '； 即用改进源码已完整复制到 ' + draft + '；';
  const system = { type: 'message', message: { role: 'system', sections: { addendum } } };
  return { draft, policy, selection, system };
}
test('an original private app edit requires the native selection and its own edit source before the UI turn', async t => {
  const { app, id, cwd, workRoot, prior, header, archive, open, binding } = piAutomation(t);
  const { draft, policy, selection, system } = appEditEntries(cwd);
  const first = { type: 'message', message: { role: 'user', submissionId: 'ui-test-1', content: draft } };
  for (const entries of [
    [policy, selection, first, system],
    [policy, { ...selection, soduworkInherited: true }, system, first],
    [policy, selection, { ...system, soduworkInherited: true }, first],
    [policy, selection, appEditEntries(path.dirname(cwd)).system, first],
    [appEditEntries(path.dirname(cwd)).policy, selection, system, first],
    [policy, selection, system, { ...first, soduworkInherited: true }],
  ]) {
    archive(header, ...entries);
    await assert.rejects(open(), { code: 'WORKSPACE_RELOCATION_REQUIRED' });
    assert.deepEqual(workspaces.read(app, id), prior);
  }
  archive(header, policy, selection, system, first);
  const manager = { getHeader: () => header, getSessionId: () => id, getEntries: () => [policy, selection, system, first] };
  assert.equal(workspaces.originalAppEdit(manager, cwd), draft);
  assert.equal(workspaces.originalAppEdit({ ...manager, getHeader: () => ({ ...header, parentSession: 'other' }) }, cwd), undefined);
  assert.equal(workspaces.originalAppEdit({ ...manager, getSessionId: () => 'other' }, cwd), undefined);
  assert.deepEqual(await open({ choose: assert.fail }), binding);
  assert.equal(workspaces.ownsScratch(workspaces.read(app, id), workRoot, cwd), false);
});
for (const indexed of ['unswitched', 'active', 'origin', 'unrelated']) test(
  'macOS validates the workspace of an older Pi automation (index path: ' + indexed + ')', async t => {
  const { app, id, cwd, file, row, automation, binding, prior, record, workRoot, open } = piAutomation(t);
  fs.appendFileSync(file, JSON.stringify({ type: 'message', message: { role: 'assistant', content: 'x'.repeat(300000) } }) + '\n');
  if (indexed !== 'unswitched') {
    row.runtimeConversationId = id;
    row.adapterId = 'dsh';
    if (indexed === 'active') row.path = 'later-segment';
    if (indexed === 'unrelated') row.path = path.join(path.dirname(file), 'unrelated.jsonl');
    await require('../main/conversation/runtime-segments').save(app, { version: 1, id, cwd,
      owner: automation.actor.owner, originAdapter: 'pi', segments: [{ adapterId: 'pi', sessionId: id, path: file }],
      active: { adapterId: 'dsh', sessionId: 'later-segment', path: 'later-segment' } });
  }
  const preview = await workspaces.previewRemount(app, row, prior, fs.statSync(record, { bigint: true }),
    { ...automation, workRoot: () => workRoot, validate() {} });
  assert.deepEqual(preview, indexed === 'unrelated' ? null : binding);
  assert.deepEqual(workspaces.read(app, id), prior);
  if (indexed === 'unrelated') {
    await assert.rejects(open(), { code: 'WORKSPACE_RELOCATION_REQUIRED' });
    assert.deepEqual(workspaces.read(app, id), prior);
    return;
  }
  const validate = t.mock.fn();
  assert.deepEqual(await open({ validate, choose: assert.fail }), binding);
  assert.equal(validate.mock.callCount(), 1);
  assert.deepEqual(workspaces.read(app, id), binding);
  assert.equal(workspaces.read(app, id).scratchRef, undefined);
  workspaces.check(binding, cwd);
});
for (const kind of ['draft', 'rework', 'direct']) test(
  'macOS verifies the original requirement directory without changing a preview (' + kind + ')', async t => {
    const form = kind !== 'direct', draft = kind === 'draft';
    const { app, id, cwd, row, automation, workRoot, memory, binding, prior, record, header, archive, open } =
      piAutomation(t, { form });
    const owner = automation.actor.owner;
    if (form) row.workOwner = owner;
    if (draft) {
      delete row.adapterId;
      delete row.creator;
      row.workOnly = true;
    } else {
      row.taskId = row.activeTaskId = 'original';
    }
    // Neither the form nor the native task requires a personal memory selection.
    fs.writeFileSync(memory, JSON.stringify({ ids: [], hub: automation.actor.identity.hub, owner }));
    const marker = { type: 'custom', customType: 'soduwork.work-entry', data: { version: 1, owner } };
    const task = { type: 'custom', customType: 'soduwork.task.binding',
      data: { schemaVersion: 2, activeTaskId: 'original', tasks: [{ taskId: 'original' }] } };
    const entries = [...(form ? [marker] : []), ...(draft ? [] : [task, { type: 'message', message: { role: 'user' } }])];
    archive(header, { type: 'session_info' }, ...entries);
    const preview = () => workspaces.previewRemount(app, row, prior, fs.statSync(record, { bigint: true }),
      { ...automation, workRoot: () => workRoot, validate() {} });
    assert.deepEqual(await preview(), binding);
    assert.deepEqual(workspaces.read(app, id), prior);
    const refuse = async () => {
      assert.equal(await preview(), null);
      await assert.rejects(open(), { code: 'WORKSPACE_RELOCATION_REQUIRED' });
      assert.deepEqual(workspaces.read(app, id), prior);
    };
    archive(header, { type: 'message', message: { role: 'user' } }, ...entries);
    await refuse();
    archive(header, form ? { ...marker, data: { version: 1, owner: 'a'.repeat(32) } }
      : { ...task, data: { ...task.data, activeTaskId: 'another' } });
    await refuse();
    archive(header, ...entries);
    row.importedHistory = true;
    await refuse();
    delete row.importedHistory;
    assert.deepEqual(await open({ choose: assert.fail }), binding);
    assert.equal(workspaces.read(app, id).scratchRef, undefined);
    assert.equal(workspaces.read(app, id).automationRef, undefined);
  });
for (const legacy of [false, true]) test(
  'a remounted direct Pi requirement recognizes ' + (legacy ? 'a legacy binding' : 'an earlier bound task'), async t => {
    const { app, id, cwd, row, automation, workRoot, binding, prior, record, header, archive, open } = piAutomation(t);
    const marker = data => ({ type: 'custom', customType: 'soduwork.task.binding', data });
    const first = marker(legacy ? { taskId: 'original', taskTitle: 'Initial task' }
      : { schemaVersion: 2, activeTaskId: 'original', tasks: [{ taskId: 'original' }] });
    const rest = [{ type: 'message', message: { role: 'user', content: 'Start work' } }];
    if (!legacy) rest.push({ type: 'message', message: { role: 'assistant', content: 'x'.repeat(300000) } },
      marker({ schemaVersion: 2, activeTaskId: 'next', tasks: [{ taskId: 'original' }, { taskId: 'next' }] }));
    archive(header, first, ...rest);
    const native = await require('../main/pi-session/session').historyEntry(app, id, { strict: true });
    assert.equal(native.ok, true, native.reason);
    Object.assign(row, native.entry);
    assert.equal(row.activeTaskId, legacy ? 'original' : 'next');
    assert.deepEqual(row.taskIds, legacy ? ['original'] : ['original', 'next']);
    const preview = () => workspaces.previewRemount(app, row, prior, fs.statSync(record, { bigint: true }),
      { ...automation, workRoot: () => workRoot, validate() {} });
    assert.deepEqual(await preview(), binding);
    assert.deepEqual(workspaces.read(app, id), prior);
    const refuse = async () => {
      assert.equal(await preview(), null);
      await assert.rejects(open(), { code: 'WORKSPACE_RELOCATION_REQUIRED' });
      assert.deepEqual(workspaces.read(app, id), prior);
    };
    archive(header, { ...first, soduworkInherited: true }, ...rest);
    await refuse();
    archive(header, marker({ taskId: 'unrelated' }), ...rest);
    await refuse();
    archive(header, marker({ schemaVersion: 2, activeTaskId: 'original', taskId: 'original' }), ...rest);
    await refuse();
    if (!legacy) {
      archive(header, first, ...rest);
      const other = t.mock.method(require('../main/pi-session/session'), 'historyEntry', async () =>
        ({ ok: true, entry: { ...native.entry, path: native.entry.path + '.other' } }));
      await refuse();
      other.mock.restore();
      archive(header, first, ...rest.slice(0, -1));
      await refuse();
    }
    archive(header, first, ...rest);
    assert.deepEqual(await open({ choose: assert.fail }), binding);
    assert.equal(workspaces.ownsScratch(binding, workRoot, cwd), false);
  });
for (const recordedRef of ['automationRef', 'appEditRef']) test(
  recordedRef + ' is bound to its owner and cannot grant artifact access', async t => {
  const { app, id, cwd, workRoot, file, row, automation, binding, prior, open } = piAutomation(t, { recordedRef });
  fs.unlinkSync(file);
  const other = require('../main/conversation/history-access').actor(app, require('./helpers/platform-session-fixture.cjs').identity('two'));
  await assert.rejects(open({ localArchive: { ...automation, actor: other } }), { code: 'WORKSPACE_RELOCATION_REQUIRED' });
  assert.deepEqual(workspaces.read(app, id), prior);
  assert.deepEqual(await open({ choose: assert.fail }), binding);
  assert.equal(workspaces.ownsScratch(binding, workRoot, cwd), false);
  assert.equal(workspaces.ownsBoundScratch(binding, workRoot, cwd), false);
  for (const patch of [{ [recordedRef]: 'chat-other-abcd' }, { scratchRef: path.basename(cwd) },
    { automationRef: path.basename(cwd), appEditRef: path.basename(cwd) }])
    assert.throws(() => workspaces.write(app, id, { ...binding, ...patch }, binding), { code: 'WORKSPACE_RELOCATION_REQUIRED' });
  const now = Date.now();
  workspaces.recoverScratch(app, row, workRoot, { id, cwd, taskId: path.basename(cwd),
    started: now - 1000, firstTurnAt: now, ended: now }, 'pi');
  assert.deepEqual(workspaces.read(app, id), binding);
});
test('an older automation can create its directory just after assigning its reference', async t => {
  const { binding, open } = piAutomation(t, { offset: -1 });
  assert.deepEqual(await open({ choose: assert.fail }), binding);
});
test('an unmarked temp project created outside the original allocation cannot inherit the automation binding', async t => {
  const { app, id, prior, open } = piAutomation(t, { offset: -60000 });
  await assert.rejects(open(), { code: 'WORKSPACE_RELOCATION_REQUIRED' });
  assert.deepEqual(workspaces.read(app, id), prior);
});
test('a Pi automation needs matching original account, workspace and native first-turn evidence', async t => {
  const { app, id, cwd, file, memory, row, automation, prior, record, header, turn, archive, birth, open } = piAutomation(t);
  const refuse = async options => {
    await assert.rejects(open(options), { code: 'WORKSPACE_RELOCATION_REQUIRED' });
    assert.deepEqual(workspaces.read(app, id), prior);
  };
  await refuse({ localArchive: undefined });
  await refuse({ validate: undefined });
  await refuse({ workRoot: path.dirname(cwd) });
  await refuse({ localArchive: { ...automation, actor: require('../main/conversation/history-access').actor(app,
    require('./helpers/platform-session-fixture.cjs').identity('two')) } });
  for (const change of [{ adapterId: 'dsh' }, { cwd: path.dirname(cwd) }, { deliveryWorkspaceKey: 'a'.repeat(32) },
    { deviceTransferId: 'transfer' }, { importedHistory: true }, { deleted: true }, { creator: { ...row.creator, account: 'two' } }]) {
    await refuse({ localArchive: { ...automation, session: { indexedHistoryRow: async () => ({ ...row, ...change }) } } });
  }
  await assert.rejects(open({ validate() { throw Error('account switched'); } }), /account switched/);
  for (const change of [{ id: 'another' }, { cwd: path.dirname(cwd) }, { parentSession: 'fork' },
    { timestamp: new Date(birth + 86400000).toISOString() }]) {
    archive({ ...header, ...change }, turn);
    await refuse();
  }
  archive(header, { type: 'message', message: { role: 'user', content: '自动化' } }, turn);
  await refuse();
  archive(header, { ...turn, soduworkInherited: true });
  await refuse();
  archive(header, turn);
  for (const linked of [record, memory, file]) {
    fs.linkSync(linked, linked + '.second');
    await refuse();
    fs.unlinkSync(linked + '.second');
  }
  fs.renameSync(file, file + '.moved');
  if (path.sep !== '\\') fs.symlinkSync(file + '.moved', file);
  await refuse();
  fs.writeFileSync(memory, JSON.stringify({ ids: [], historyProtection: 'account', owner: 'b'.repeat(32), hub: row.creator.hub }));
  fs.renameSync(file + '.moved', file);
  await refuse();
});

test('a replacement at the same path cannot inherit a legacy Pi workspace', async t => {
  const { app, id, cwd, prior, open } = piAutomation(t);
  await assert.rejects(open({ validate() {
    fs.renameSync(cwd, path.join(path.dirname(cwd), 'moved'));
    fs.mkdirSync(cwd);
  } }), { code: 'WORKSPACE_RELOCATION_REQUIRED' });
  assert.deepEqual(workspaces.read(app, id), prior);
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

test('the real owner preview admits an explicit replacement on its original session without a turn', async t => {
  const { f, id, close } = await require('./fixture/archived-pi-chat.cjs').archivedPiChat(t);
  const memory = require('../main/conversation/session-memory'), identity = await f.identity();
  memory.bind(f.app, id, identity, [], true);
  memory.protectHistory(f.app, id, identity, { prompt: 'fixture context' });
  const view = await f.handlers.get('pi-session-open')(f.event, { chatId:id, historyIntent:'view', previewOnly:true });
  assert.equal(view.ok, true, view.reason);
  assert.equal(view.snapshot.execution.ownerHistoryPreview, true);
  const resumed = await f.openInstalled({ chatId:id, historyIntent:'view', ownerModelRef:view.ref,
    modelName:'fixture-model', modelProviderId:'selected-provider' });
  assert.equal(resumed.ok, true, resumed.reason);
  assert.equal(resumed.sessionId, id);
  const options = f.engine.open.mock.calls.at(-1).arguments[0];
  assert.equal(options.modelName, 'fixture-model');
  assert.equal(options.modelProviderId, 'selected-provider');
  assert.deepEqual(f.turns, []);
  await close(view.ref);
  await close(resumed.ref);
});

for (const scenario of ['automation', 'app edit']) test(
  'macOS IPC previews a private Pi ' + scenario + ' without writing and restores its remounted directory on resume',
  { skip: process.platform !== 'darwin' }, async t => {
    const { f, id, row, file, openView, close } = await require('./fixture/archived-pi-chat.cjs').archivedPiChat(t);
    const workRoot = path.join(fs.realpathSync.native(f.root), 'SoduWork');
    const birth = Number(fs.statSync(row.cwd, { bigint: true }).birthtimeNs / 1000000n);
    const cwd = path.join(workRoot, 'temp', 'chat-' + (birth - 20).toString(36) + '-abcd');
    fs.mkdirSync(path.dirname(cwd), { recursive: true });
    fs.renameSync(row.cwd, cwd);
    fs.writeFileSync(path.join(f.root, 'chat-config.json'), JSON.stringify({ workDir: workRoot }));
    const entries = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    Object.assign(entries[0], { cwd, timestamp: new Date(birth + 50).toISOString() });
    const user = entries.find(entry => entry.message?.role === 'user');
    user.message.submissionId = 'automation-test';
    if (scenario === 'app edit') {
      const { policy, selection, system } = appEditEntries(cwd);
      user.message.submissionId = 'ui-test-1';
      let parentId = user.parentId;
      const metadata = [policy, selection, system].map((entry, n) => {
        const record = { ...entry, id: 'abcde00' + n, timestamp: user.timestamp, parentId };
        parentId = record.id;
        return record;
      });
      user.parentId = parentId;
      entries.splice(entries.indexOf(user), 0, ...metadata);
    }
    const archive = entries.map(entry => JSON.stringify(entry) + '\n').join('');
    fs.writeFileSync(file, archive);
    await f.installed.deviceHistory.register([{ ...row, cwd }]);
    const memory = require('../main/conversation/session-memory'), identity = await f.identity();
    memory.bind(f.app, id, identity, [], true);
    memory.protectHistory(f.app, id, identity, { prompt: 'fixture context' });
    const { binding, prior } = simulateRemount(f.app, id, cwd);
    const picker = t.mock.method(workspaces, 'pick', assert.fail);
    const preview = await f.handlers.get('pi-session-open')(f.event, { chatId: id, historyIntent: 'view', previewOnly: true });
    assert.equal(preview.ok, true, preview.reason);
    assert.equal(preview.snapshot.execution.ownerHistoryPreview, true);
    assert.equal(preview.snapshot.execution.canContinueOnDevice, true);
    if (scenario === 'app edit') assert.equal(preview.snapshot.execution.continuationAccess?.mode, 'standard');
    else {
      assert.equal(preview.snapshot.execution.legacyAccess, true);
      assert.equal(preview.snapshot.accessPolicy, undefined);
    }
    assert.ok(preview.snapshot.tools.length);
    assert.equal(f.engine.open.mock.callCount(), 0);
    assert.deepEqual(workspaces.read(f.app, id), prior);
    const resumed = await openView();
    assert.equal(resumed.ok, true, resumed.reason);
    assert.equal(resumed.cwd, cwd);
    assert.equal(resumed.sessionId, id);
    assert.equal(picker.mock.callCount(), 0);
    assert.equal(f.engine.open.mock.callCount(), 1);
    assert.deepEqual(workspaces.read(f.app, id), binding);
    assert.equal(fs.readFileSync(file, 'utf8'), archive);
    assert.deepEqual(f.turns, []);
    await close(preview.ref);
    await close(resumed.ref);
  });
