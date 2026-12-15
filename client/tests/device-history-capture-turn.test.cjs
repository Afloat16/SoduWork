'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const bindings = require('../main/conversation/workspace-binding.cjs');
const archive = require('../main/conversation/device-artifact-archive.cjs');
const journals = require('../main/conversation/file-change-journal');

function fixture(t, options = {}) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'capture-work-form-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const workRoot = path.join(profile, 'workspaces'), allocation = 'chat-' + crypto.randomUUID();
  const cwd = path.join(workRoot, 'temp', allocation), app = { getPath: () => profile };
  fs.mkdirSync(cwd, { recursive: true });
  const row = { id: crypto.randomUUID(), cwd, adapterId: 'pi', taskIds: ['synthetic-task'], ...options.row };
  let current = true, body, saved = 0, authorized = 0;
  const messages = [];
  const history = require('../main/conversation/device-history.cjs').create({ app, session: {},
    store: { deviceHistory: () => body, saveDeviceHistory: (id, next) => {
      assert.equal(id, row.id); body = { ...next, digest: 'saved-' + ++saved }; return { ok: true };
    } }, resolve: async () => row, workRoot: () => workRoot, identityOf: () => ({}), register: async () => {},
    guard: () => () => { assert.equal(current, true, 'account guard must stay current'); },
    authorize: () => { assert.equal(current, true); authorized++; }, allowsArtifacts: () => true });
  let binding = bindings.capture(cwd);
  if (options.binding !== false) bindings.write(app, row.id, binding, null);
  return { app, profile, workRoot, allocation, cwd, row, history,
    get body() { return body; }, get saved() { return saved; }, get authorized() { return authorized; },
    setCurrent(value) { current = value; },
    setBinding(patch) {
      const next = { ...binding, ...patch };
      bindings.write(app, row.id, next, binding); binding = next;
    },
    async capture(name = '端午节.md', bytes = '一份已完成的范文', overrides = {}) {
      const before = await journals.snapshot(row.cwd);
      fs.writeFileSync(path.join(row.cwd, name), bytes);
      const turnId = overrides.turnId || crypto.randomUUID();
      const userMessageIndex = overrides.userMessageIndex ?? messages.length;
      const journal = { ...journals.compare(before, await journals.snapshot(row.cwd), { turnId }), userMessageIndex };
      messages.push({ role: 'user', text: '生成范文', submissionId: turnId },
        { role: 'assistant', done: true, text: '已完成：`' + name + '`' });
      const snapshot = overrides.snapshot || { messages: messages.slice(), tools: [] };
      await history.captureTurn(row.id, { ref: 'chat-mxk5r8ir-17fi', snapshot,
        ...overrides, journal: { ...journal, ...overrides.journal } });
      return turnId;
    } };
}

test('a prebuilt Pi requirement archives immutable turns with its bound UUID allocation and a different runtime ref', async t => {
  const f = fixture(t), original = bindings.read(f.app, f.row.id);
  assert.equal(original.scratchRef, undefined);
  assert.equal(require('../main/conversation/runtime-segments').read(f.app, f.row.id), null);
  const first = await f.capture();
  assert.equal(f.saved, 1);
  assert.equal(f.authorized, 1);
  assert.equal(f.body.historyProtection, 'account');
  const md = f.body.localArtifactHistory.archive.versions.find(item => item.turnId === first);
  assert.equal(md.relative, '端午节.md');
  assert.equal(md.source.userMessageIndex, 0);
  const firstSource = structuredClone(md.source);
  assert.equal(md.sha256, crypto.createHash('sha256').update('一份已完成的范文').digest('hex'));
  const second = await f.capture('端午节.html', '<h1>修订后的范文</h1>', { userMessageIndex: 2 });
  const versions = f.body.localArtifactHistory.archive.versions;
  assert.deepEqual(versions.map(item => item.turnId).sort(), [first, second].sort());
  assert.equal(versions.find(item => item.turnId === second).source.userMessageIndex, 2);
  assert.deepEqual(versions.find(item => item.turnId === first).source, firstSource, 'the original delivery retains its first-turn source');
  const folder = archive.location(f.profile, f.row.id, f.body.localArtifactHistory.archive);
  assert.equal(fs.readFileSync(path.join(folder, '端午节.md'), 'utf8'), '一份已完成的范文');
  assert.deepEqual(bindings.read(f.app, f.row.id), original, 'capture does not grant execution permissions or rewrite old bindings');
});

test('UUID basename alone cannot grant capture without a persisted binding or requirement authorization', async t => {
  for (const options of [{ binding: false }, { row: { taskIds: [] } }]) {
    const f = fixture(t, options);
    await f.capture();
    assert.equal(f.saved, 0);
    assert.equal(fs.existsSync(path.join(f.profile, 'conversation-artifacts')), false);
  }
});

test('a bound UUID allocation still requires the original physical directory identity', async t => {
  const f = fixture(t);
  fs.renameSync(f.cwd, f.cwd + '-original');
  fs.mkdirSync(f.cwd);
  await f.capture();
  assert.equal(f.saved, 0);
});

test('a requirement binding cannot turn a project or a replacement into an implicit scratch allocation', async t => {
  for (const patch of [{ replaced: true }, { unverifiedAliases: [path.resolve(os.tmpdir(), 'old-workspace')] },
    { deliveryWorkspaceKey: crypto.randomUUID() }]) {
    const f = fixture(t);
    f.setBinding(patch);
    await f.capture();
    assert.equal(f.saved, 0, JSON.stringify(patch));
  }
  for (const name of ['project', 'chat-abcdef-1234']) {
    const f = fixture(t);
    const old = f.cwd, destination = path.join(f.workRoot, name === 'project' ? 'projects' : 'temp', name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.renameSync(old, destination);
    f.row.cwd = destination;
    bindings.write(f.app, f.row.id, bindings.capture(destination), bindings.read(f.app, f.row.id));
    await f.capture();
    assert.equal(f.saved, 0, name);
  }
});

test('a linked UUID allocation and an allocation outside the configured work root are rejected', async t => {
  const linked = fixture(t), real = path.join(linked.workRoot, 'original');
  fs.renameSync(linked.cwd, real);
  fs.symlinkSync(real, linked.cwd, process.platform === 'win32' ? 'junction' : 'dir');
  await linked.capture();
  assert.equal(linked.saved, 0);
  const outside = fixture(t), destination = path.join(outside.profile, 'temp', outside.allocation);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.renameSync(outside.cwd, destination);
  outside.row.cwd = destination;
  bindings.write(outside.app, outside.row.id, bindings.capture(destination), bindings.read(outside.app, outside.row.id));
  await outside.capture();
  assert.equal(outside.saved, 0);
});

test('a verified UUID binding does not bypass journal completeness, root matching or the account guard', async t => {
  for (const journal of [{ truncated: true }, { turnId: '' }, { files: [] }, { cwd: path.resolve(os.tmpdir()) }]) {
    const f = fixture(t);
    await f.capture('端午节.md', 'completed', { journal });
    assert.equal(f.saved, 0, JSON.stringify(journal));
  }
  const f = fixture(t);
  f.setCurrent(false);
  await assert.rejects(f.capture(), /account guard/);
  assert.equal(f.saved, 0);
});
