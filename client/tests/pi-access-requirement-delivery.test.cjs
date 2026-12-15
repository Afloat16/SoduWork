'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { create } = require('../e2e/fixtures/resumed-pi.cjs');
const policy = require('../main/access-control/policy');
const { answerHandler, changeHandler } = require('../main/access-control/ipc');
const { capture } = require('../main/pi-session/task-delivery.cjs');

for (const scenario of ['full', 'once', 'stop', 'plugin', 'during-repair',
  'valid-plugin-full', 'valid-plugin-once', 'invalid-plugin-once']) {
  test('permission handling preserves the Pi requirement outcome: ' + scenario, { timeout: 30000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-requirement-access-'));
    const f = await create(root);
    t.after(async () => { await f.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const pluginId = 'local:plugin-builder';
    const h = await f.open({ resumePath: '', accessPolicy: policy.create('standard', f.cwd),
      resolvePlugins: async ids => {
        assert.deepEqual(ids, [pluginId]);
        return { items: [{pluginId, name: 'Plugin Developer', context: 'Build a reusable plugin.'}] };
      } });
    const owner = { webContents: { id: 17 } };
    h.attachedWindow = owner;
    const sessions = new Map([[h.ref, h]]);
    const change = changeHandler({ session: sessions,
      BrowserWindow: { fromWebContents: () => owner }, confirmFullAccess: async () => true });
    const isDraft = scenario.includes('plugin') || scenario === 'during-repair';
    const once = scenario === 'once' || scenario.endsWith('-once');
    const validDraft = JSON.stringify({ template: 'method', key: 'fixture-method', name: 'Fixture method',
      version: '1.0.0', description: 'Summarize a document', instructions: 'Summarize the supplied document.' });
    const name = isDraft ? 'soduwork-plugin-draft.json' : '冬天.md';
    const content = scenario.startsWith('valid-plugin') ? validDraft : isDraft ? '{invalid' : '# 冬天\n雪落在屋檐上。';
    const external = path.join(root, 'verification.txt');
    let modelRunning;
    const stoppingPoint = new Promise(resolve => { modelRunning = resolve; });
    f.reply((body, count) => {
      if (count === 1) return { tool: 'write', args: { path: name, content } };
      if (scenario === 'during-repair' && count === 2) return { text: '已生成插件草稿。' };
      if (count === (scenario === 'during-repair' ? 3 : 2)) {
        if (scenario === 'during-repair') {
          assert.match(JSON.stringify(body.messages.at(-1)), /soduwork-internal-plugin-repair/);
        }
        return { tool: 'write', args: { path: external, content: 'checked' } };
      }
      if (scenario === 'stop') return { respond(response) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.flushHeaders();
        modelRunning();
      } };
      if (scenario === 'invalid-plugin-once' && count === 4) {
        assert.match(JSON.stringify(body.messages.at(-1)), /soduwork-internal-plugin-repair/);
        return { tool: 'write', args: { path: name, content: validDraft } };
      }
      return { text: '文件已保存并核验。' };
    });

    let pending;
    const permission = new Promise(resolve => { pending = resolve; });
    const remove = h.on(() => {
      const snap = h.snapshot();
      if (snap.pendingPermissions?.length) pending(snap);
    });
    t.after(remove);
    const receipts = [];
    let delivery;
    const item = h.submit(isDraft ? 'Create the plugin draft and verify it.' : '保存冬天.md，并写入核验记录。', [], {
      ...(isDraft ? {pluginIds: [pluginId]} : {}),
      taskId: 'requirement', submissionId: 'initial-turn',
      afterTurn: async state => {
        receipts.push(state);
        if (state === 'completed') delivery = await capture(h, 'completed');
      },
    });
    const before = await permission;
    const turnSince = h.outputSnapshot().turnSince;
    assert.equal(before.status, 'waiting-user');
    assert.equal(before.accessPolicy.mode, 'standard');
    assert.equal(fs.existsSync(external), false);
    const event = { sender: owner.webContents };
    const request = before.pendingPermissions[0];
    const ack = once
      ? await answerHandler(sessions)(event, h.ref, { requestId: request.requestId, policyRevision: request.policyRevision, decision: 'once' })
      : await change(event, h.ref, 'full', before.accessPolicy.revision);
    assert.equal(ack.ok, true);
    if (scenario === 'stop') { await stoppingPoint; await h.cancel(); }
    const result = await item.completion;
    assert.equal(h.snapshot().accessPolicy.mode, once ? 'standard' : 'full');
    if (once) assert.equal(h.snapshot().accessPolicy.revision, before.accessPolicy.revision);
    assert.equal(fs.readFileSync(external, 'utf8'), 'checked');
    assert.equal(fs.readFileSync(path.join(f.cwd, name), 'utf8'), scenario === 'invalid-plugin-once' ? validDraft : content);
    assert.equal(f.requests.length, scenario === 'during-repair' ? 4 : scenario === 'invalid-plugin-once' ? 5 : 3,
      'permission changes do not replay the request or launch additional plugin repairs');
    if (scenario === 'full' || scenario === 'once') {
      assert.equal(result.snapshot.status, 'idle');
      assert.deepEqual(receipts, ['completed']);
      const output = h.outputSnapshot();
      assert.equal(output.turnSince, turnSince, 'tool approval belongs to the same artifact journal');
      assert.equal(output.files.find(file => file.relative === name)?.changedInTurn, true);
      assert.deepEqual(delivery.files.map(file => [file.name, file.category, Buffer.from(file.data, 'base64').toString()]),
        [[name, 'primary', content]]);
    } else if (scenario.startsWith('valid-plugin') || scenario === 'invalid-plugin-once') {
      assert.equal(result.ok, true, result.reason);
      assert.equal(result.pluginValidation.state, 'ready');
      assert.deepEqual(receipts, ['completed']);
    } else if (scenario === 'stop') {
      assert.deepEqual(receipts, ['stopped']);
      assert.equal(delivery, undefined);
    } else {
      // A stale authorization may not repair or deliver an invalid package.
      assert.deepEqual(receipts, ['failed']);
      assert.equal(result.failureKind, 'plugin-repair');
      assert.match(result.reason, /权限/);
      if (scenario === 'plugin') {
        const receipt = h.outputSnapshot().pluginValidation.find(row => row.relative === name);
        assert.equal(receipt?.state, 'invalid');
        assert.ok(receipt.diagnostic?.message);
      }
      assert.notEqual(result.manualStop, true);
      assert.equal(delivery, undefined);
    }
  });
}

test('a downgrade during Pi plugin generation cannot publish a ready receipt', { timeout: 30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-authoring-downgrade-'));
  const f = await create(root);
  t.after(async () => { await f.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const full = policy.create('full', f.cwd);
  const handle = await f.open({ resumePath: '', accessPolicy: full });
  const requestHeld = Promise.withResolvers();
  f.reply((body, count) => {
    if (count === 1) return { tool: 'write', args: { path: 'soduwork-plugin-draft.json',
      content: JSON.stringify({template: 'method', key: 'fixture', name: 'Fixture', version: '1.0.0',
        description: 'A reusable method', instructions: 'Summarize the document.'}) } };
    if (count === 2) return { respond(response) {
      response.writeHead(200, {'content-type': 'text/event-stream'});
      response.flushHeaders();
      requestHeld.resolve();
    }};
    return { text: 'Finished.' };
  });
  const item = handle.submit('Create the plugin draft', []);
  await requestHeld.promise;
  assert.equal((await handle.setAccessPolicy(policy.next('readonly', f.cwd, full, full.revision), full.revision)).ok, true);
  const result = await item.completion;
  assert.equal(handle.snapshot().accessPolicy.mode, 'readonly');
  assert.equal(result.cancelled, true);
  assert.equal(handle.outputSnapshot().pluginValidation.some(row => row.state === 'ready'), false);
  assert.equal(f.requests.some(request => JSON.stringify(request.messages.at(-1)).includes('soduwork-internal-plugin-repair')), false);
});
