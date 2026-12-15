'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const bindings = require('../main/conversation/workspace-binding.cjs');
const deliveries = require('../main/conversation/delivery-workspace.cjs');

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-project-binding-')));
  const cwd = path.join(root, 'project'), id = 'project-conversation';
  fs.mkdirSync(cwd);
  const app = { getPath: () => root }, binding = bindings.capture(cwd);
  bindings.write(app, id, binding, null);
  const file = path.join(root, 'conversation-workspaces', crypto.createHash('sha256').update(id).digest('hex') + '.json');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, cwd, id, app, binding, file };
}

test('a project delivery namespace is persisted privately before the first message and binds idempotently', t => {
  const f = fixture(t), workspace = deliveries.allocate(f.cwd);
  const bound = bindings.bindDelivery(f.app, f.id, f.binding, workspace);
  assert.deepEqual(bound, { ...f.binding, deliveryWorkspaceKey: workspace.key });
  assert.deepEqual(bindings.read(f.app, f.id), bound);
  assert.deepEqual(fs.readdirSync(f.root).sort(), ['conversation-workspaces', 'project']);
  const before = fs.statSync(f.file, { bigint: true });
  assert.deepEqual(bindings.bindDelivery(f.app, f.id, bound, workspace), bound);
  assert.deepEqual(bindings.bindDelivery(f.app, f.id, f.binding, workspace), bound);
  const after = fs.statSync(f.file, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
});

test('a bound project cannot adopt another conversation delivery namespace', t => {
  const f = fixture(t), workspace = deliveries.allocate(f.cwd);
  const bound = bindings.bindDelivery(f.app, f.id, f.binding, workspace);
  assert.throws(() => bindings.bindDelivery(f.app, f.id, bound, deliveries.allocate(f.cwd)),
    error => error.code === 'WORKSPACE_RELOCATION_REQUIRED' && /成果目录/.test(error.message));
  assert.deepEqual(bindings.read(f.app, f.id), bound);
});

test('delivery binding compares the original workspace record before persisting its namespace', t => {
  const f = fixture(t), workspace = deliveries.allocate(f.cwd);
  const newer = { ...f.binding, scratchRef: 'newer-allocation' };
  bindings.write(f.app, f.id, newer, f.binding);
  assert.throws(() => bindings.bindDelivery(f.app, f.id, f.binding, workspace),
    error => error.code === 'WORKSPACE_RELOCATION_REQUIRED');
  assert.deepEqual(bindings.read(f.app, f.id), newer);
  assert.throws(() => bindings.bindDelivery(f.app, 'unrecorded-conversation', f.binding, workspace),
    error => error.code === 'WORKSPACE_RELOCATION_REQUIRED');
  assert.equal(bindings.read(f.app, 'unrecorded-conversation'), null);
});

test('workspace records reject malformed optional delivery namespace keys', t => {
  const f = fixture(t);
  assert.deepEqual(bindings.read(f.app, f.id), f.binding);
  for (const key of ['', null, 7, '../sibling', crypto.randomUUID().toUpperCase()]) {
    fs.writeFileSync(f.file, JSON.stringify({ ...f.binding, deliveryWorkspaceKey: key }));
    assert.throws(() => bindings.read(f.app, f.id),
      error => error.code === 'WORKSPACE_RECORD_UNAVAILABLE', String(key));
  }
  const key = crypto.randomUUID();
  fs.writeFileSync(f.file, JSON.stringify({ ...f.binding, deliveryWorkspaceKey: key }));
  assert.equal(bindings.read(f.app, f.id).deliveryWorkspaceKey, key);
});

test('delivery binding verifies the selected project and its recorded physical directory identity', t => {
  const f = fixture(t), other = path.join(f.root, 'other-project');
  fs.mkdirSync(other);
  assert.throws(() => bindings.bindDelivery(f.app, f.id, f.binding, deliveries.allocate(other)), /成果目录已变化/);
  const workspace = deliveries.allocate(f.cwd);
  fs.renameSync(f.cwd, path.join(f.root, 'original-project'));
  fs.mkdirSync(f.cwd);
  assert.throws(() => bindings.bindDelivery(f.app, f.id, f.binding, workspace),
    error => error.code === 'WORKSPACE_RELOCATION_REQUIRED');
  assert.deepEqual(bindings.read(f.app, f.id), f.binding);
});

test('delivery binding rejects a namespace whose draft directory becomes a link', t => {
  const f = fixture(t), workspace = deliveries.allocate(f.cwd), outside = path.join(f.root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(f.cwd, '.soduwork-drafts'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => bindings.bindDelivery(f.app, f.id, f.binding, workspace));
  assert.deepEqual(bindings.read(f.app, f.id), f.binding);
});

test('relocating the original project retains its conversation delivery namespace', async t => {
  const f = fixture(t), workspace = deliveries.allocate(f.cwd);
  bindings.bindDelivery(f.app, f.id, f.binding, workspace);
  const moved = path.join(f.root, 'renamed-project');
  fs.renameSync(f.cwd, moved);
  const recovered = await bindings.resolve(f.app, f.id, f.cwd);
  assert.equal(recovered.cwd, moved);
  assert.equal(recovered.identity, f.binding.identity);
  assert.equal(recovered.deliveryWorkspaceKey, workspace.key);
  assert.deepEqual(bindings.read(f.app, f.id), recovered);
  const resumed = deliveries.allocate(recovered.cwd, recovered.deliveryWorkspaceKey);
  assert.deepEqual(bindings.bindDelivery(f.app, f.id, recovered, resumed), recovered);
});

test('an explicitly confirmed replacement project retains the namespace while recording the changed directory identity', async t => {
  const f = fixture(t), workspace = deliveries.allocate(f.cwd);
  bindings.bindDelivery(f.app, f.id, f.binding, workspace);
  const held = path.join(f.root, 'held'), replacement = path.join(f.root, 'replacement-project');
  fs.mkdirSync(held);
  fs.renameSync(f.cwd, path.join(held, 'original-project'));
  fs.mkdirSync(replacement);
  let confirmed = false, validated = false;
  const recovered = await bindings.resolve(f.app, f.id, f.cwd, {
    choose: async () => replacement,
    confirmReplacement: async () => { confirmed = true; return true; },
    validate: async ({ replacement } = {}) => { validated = replacement === true; },
  });
  assert.equal(confirmed, true);
  assert.equal(validated, true);
  assert.equal(recovered.cwd, replacement);
  assert.notEqual(recovered.identity, f.binding.identity);
  assert.equal(recovered.replaced, true);
  assert.equal(recovered.deliveryWorkspaceKey, workspace.key);
  assert.ok(recovered.unverifiedAliases.includes(f.cwd));
  assert.deepEqual(bindings.read(f.app, f.id), recovered);
  assert.deepEqual(bindings.bindDelivery(f.app, f.id, recovered,
    deliveries.allocate(recovered.cwd, recovered.deliveryWorkspaceKey)), recovered);
});
