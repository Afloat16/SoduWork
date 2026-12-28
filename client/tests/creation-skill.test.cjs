'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fixture = require('./fixture/pi-skill-model.cjs');

function packageDir(root, name, description, instructions) {
  const dir = path.join(root, 'packages', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), ['---', 'name: ' + name, 'description: ' + description,
    '---', instructions].join('\n'));
  return dir;
}

test('Pi supplies enabled descriptions and loads a guide only on the model’s actual read', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-creation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // A broad name is insufficient to select a workflow with narrower prerequisites.
  const marker = 'Fixture instructions for converting existing images only.';
  const avatar = packageDir(root, 'imagegen', 'Convert existing images into square avatars for profile pictures.', marker);
  const unrelated = packageDir(root, 'my-report', 'Reconcile monthly payments.', 'Unrelated fixture instructions.');
  const requests = ['生成一个可爱的小女孩', '请把工作目录里的 source.png 转成头像。', '请解释这种图像转换的原理。'];
  const reads = [];
  let turn = 0;
  const { session } = await fixture.open(t, root, {
    skillDirs: [avatar, unrelated], optionalSkillDirs: [avatar, unrelated],
  }, { respond(body) {
    const last = body.messages.at(-1);
    if (last.role === 'tool') {
      assert.ok(JSON.stringify(last.content).includes(marker));
      reads.push(turn);
      return;
    }
    assert.equal(last.role, 'user');
    assert.ok(JSON.stringify(last.content).includes(requests[turn]));
    assert.match(JSON.stringify(last.content), /Convert existing images into square avatars/);
    assert.ok(!JSON.stringify(last.content).includes(marker));
    const system = JSON.stringify(body.messages.filter(row => row.role === 'system' || row.role === 'developer'));
    assert.match(system, /Convert existing images into square avatars/);
    assert.match(system, /所需输入和交付物都符合/);
    assert.ok(!system.includes(marker));
    if (turn === 1) return { index: 0, finish_reason: 'tool_calls', delta: { role: 'assistant',
      tool_calls: [{ index: 0, id: 'selected-by-model', type: 'function', function: { name: 'read',
        arguments: JSON.stringify({ path: path.join(avatar, 'SKILL.md') }) } }] } };
  } });
  for (const text of requests) {
    if (turn === 1) {
      const source = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPgMvoAAAF2AS0I82MqAAAAAElFTkSuQmCC', 'base64');
      fs.writeFileSync(path.join(root, 'work', 'source.png'), source);
    }
    const result = await session.submit(text).completion;
    assert.equal(result.ok, true, result.reason);
    turn++;
  }
  assert.deepEqual(reads, [1]);
  assert.deepEqual(session.snapshot().messages.filter(msg => msg.role === 'user').map(msg => msg.text), requests);
});

test('the turn reminder uses only automatically visible metadata and keeps large catalogs in the SDK', () => {
  const reminder = require('../main/conversation/agent-contract').skillReminder;
  const manual = { name: 'explicit-only', description: 'Manual action', disableModelInvocation: true };
  assert.equal(reminder([manual]), '');
  const text = reminder([manual, { name: 'frontend-design', description: 'Build interfaces', body: 'Guide instructions' }]);
  assert.match(text, /Build interfaces/);
  assert.doesNotMatch(text, /explicit-only|Guide instructions/);
  const longDescription = '长'.repeat(4096);
  assert.ok(!reminder([{ name: 'large', description: longDescription }]).includes(longDescription));
});

test('a Pi model without tool calls still receives an ordinary request with desktop capabilities enabled', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-text-only-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  const description = 'Compose a seasonal verse example.';
  const dir = packageDir(root, 'verse-writing', description, 'Follow the verse workflow.');
  const { session } = await fixture.open(t, root, { skillDirs: [dir], optionalSkillDirs: [dir], capabilityIds: ['browser', 'office'] }, {
    model: { capabilityProfile: { toolCalling: { state: 'unsupported' } } },
    respond(body) {
      calls++;
      assert.equal(body.tools?.length || 0, 0);
      assert.match(JSON.stringify(body.messages.at(-1)), /写一首春天的短诗/);
      assert.ok(!JSON.stringify(body.messages.at(-1)).includes(description));
    },
  });
  const reply = await session.submit('写一首春天的短诗').completion;
  assert.equal(reply.ok, true, reply.reason);
  assert.equal(calls, 1);
});

test('Pi projects the skill hint only onto the current request across revocation, archive recovery and model change', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-current-skill-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = path.join(root, 'first'), second = path.join(root, 'second');
  fs.mkdirSync(first); fs.mkdirSync(second);
  const description = 'Review a confidential campaign budget marker.';
  const dir = packageDir(root, 'budget-check', description, 'Only the real read can expose this body.');
  const packet = dirs => ({ skillDirs: dirs, optionalSkillDirs: dirs, capabilityIds: [] });
  let selection = packet([dir]), archive;
  const original = 'Read the evidence file.';
  const evidence = 'The prior tool result remains readable.';
  await t.test('disable the guide during a persistent conversation', async sub => {
    const { SessionManager } = await import('@earendil-works/pi-coding-agent');
    const cwd = path.join(first, 'work');
    const manager = SessionManager.create(cwd, path.join(root, 'sessions'));
    sub.mock.method(SessionManager, 'inMemory', () => manager);
    const bodies = [];
    const { session } = await fixture.open(sub, first, { ...selection, resolveEnabledSkills: async () => selection }, {
      respond(body) {
        bodies.push(body);
        if (bodies.length === 1) return { index: 0, finish_reason: 'tool_calls', delta: { role: 'assistant',
          tool_calls: [{ index: 0, id: 'evidence-read', type: 'function', function: { name: 'read',
            arguments: JSON.stringify({ path: path.join(cwd, 'evidence.txt') }) } }] } };
      },
    });
    fs.writeFileSync(path.join(cwd, 'evidence.txt'), evidence);
    const metadata = { promptText: 'Preserve this unrelated material note.' };
    assert.equal((await session.submit(original, [], metadata).completion).ok, true);
    assert.ok(JSON.stringify(bodies[0].messages.at(-1)).includes(description));
    assert.ok(JSON.stringify(bodies[1].messages.find(row => row.role === 'user')).includes(description));
    selection = packet([]);
    assert.equal((await session.submit('Now just continue.').completion).ok, true);
    const replay = JSON.stringify(bodies.at(-1).messages);
    assert.ok(!replay.includes(description));
    for (const retained of [original, metadata.promptText, evidence]) assert.ok(replay.includes(retained));
    archive = session.resumeLocation();
    const branch = fs.readFileSync(archive, 'utf8');
    assert.ok(!branch.includes('执行本轮请求前，先核对已启用的技能目录'));
    assert.ok(branch.includes('evidence-read'));
  });
  const recovered = [];
  const { session } = await fixture.open(t, second, { ...selection, resolveEnabledSkills: async () => selection,
    resumePath: archive, resumeCwd: path.join(first, 'work'), modelName: 'replacement-chat-model' }, {
    model: { id: 'replacement-chat-model' }, respond(body) { recovered.push(body); },
  });
  assert.equal((await session.submit('Continue after reopening.').completion).ok, true);
  assert.equal(recovered.at(-1).model, 'replacement-chat-model');
  const replay = JSON.stringify(recovered.at(-1).messages);
  assert.ok(!replay.includes(description));
  assert.ok(replay.includes(original));
  assert.ok(replay.includes(evidence));
});
