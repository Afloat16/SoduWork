'use strict';

// Exercise the production Pi lifecycle and SDK against a loopback model. Only
// provider responses are synthetic; file writes, reads and delivery gates run.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resultState } = require('../main/pi-session/task-turn');

function messageText(message) {
  if (Array.isArray(message?.blocks)) return message.blocks.filter(block => block.kind === 'text')
    .map(block => block.text || '').join('\n');
  return typeof message?.content === 'string' ? message.content
    : (message?.content || []).map(part => part.text || '').join('\n');
}
function promptFacts(body) {
  const prompt = messageText(body.messages.findLast(message => message.role === 'user'));
  return JSON.parse(prompt.slice(prompt.indexOf('{'), prompt.lastIndexOf('}') + 1));
}
function isolatedRole(body) {
  const system = body.messages.filter(message => message.role === 'system').map(messageText).join('\n');
  if (system.includes('[SoduWork Independent Delivery Verifier]')) return 'review';
  if (system.includes('[SoduWork Delivery Presenter]')) return 'present';
  return 'worker';
}
function reviewReply(facts, repair) {
  return { text: JSON.stringify({
    verdict: repair ? 'repair' : 'pass',
    summary: repair ? '请重新读取文档核对正文。' : '成果与完成标准一致。',
    scores: facts.qualityDimensions.map(dimension => ({
      dimension: dimension.key, score: 95, reason: '隔离样本符合完成标准。',
      action: '', evidence: ['已核对提供的真实文件与工具证据。'],
    })),
    gaps: repair ? [{ check: 'acceptance_1', reason: '需要再次读取正文核对。', action: '仅重新读取已有文档，再次提供同一文件链接。' }] : [],
    evidence: ['内容已经核对。'], deliverables: [],
  }) };
}
function presentationReply(facts) {
  return { text: JSON.stringify({
    title: facts.status === 'completed' ? '成果已完成' : '成果需要处理',
    summary: facts.status === 'completed' ? '已完成约定成果，可直接使用。' : '已有成果仍有验收缺口。',
    deliverables: facts.deliverables,
    verification: ['已核对实际内容。'], limitations: facts.limitations,
  }) };
}
async function fixture(t, goal, acceptance) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-goal-document-'));
  const f = await require('../e2e/fixtures/resumed-pi.cjs').create(root);
  t.after(async () => { await f.close(); fs.rmSync(root, { recursive: true, force: true }); });
  // A repository-root Markdown file must be accepted from this goal's explicit
  // reply and byte receipt, rather than a standalone workspace inference.
  fs.mkdirSync(path.join(f.cwd, '.git'));
  await f.open({ resumePath: '', intent: 'goal', goal, acceptance });
  return f;
}

for (const repair of [false, true]) {
  test(repair ? 'Pi document goal retains its delivery across a read-only repair cycle'
    : 'Pi document goal delivers a new repository-root Markdown file on its first review',
  { timeout: 20000 }, async t => {
    const name = '春天文档.md', content = '# 春天\n\n春风吹暖大地。\n柳树长出嫩芽。\n燕子飞回屋檐。\n';
    const goal = `在当前项目根目录创建 Markdown 文档《${name}》，标题为“春天”，正文三句话，读取核对后用文件链接交付。`;
    const f = await fixture(t, goal, '文件真实存在、非空可读，回复提供文件链接。');
    const reviews = [], presentations = [], workerCalls = [];
    const actions = [
      { tool: 'write', args: { path: name, content } },
      { tool: 'read', args: { path: name } },
      { text: `已创建并读取核对：[${name}](${name})` },
      ...(repair ? [
        { tool: 'read', args: { path: name } },
        { text: `已再次读取核对，无需修改：[${name}](${name})` },
      ] : []),
    ];
    f.reply(body => {
      const role = isolatedRole(body);
      if (role === 'review') {
        const facts = promptFacts(body); reviews.push(facts);
        return reviewReply(facts, repair && reviews.length === 1);
      }
      if (role === 'present') {
        const facts = promptFacts(body); presentations.push(facts);
        return presentationReply(facts);
      }
      workerCalls.push(body);
      return actions.shift() || { text: `成果：[${name}](${name})` };
    });
    const result = await f.handle.submit(goal, [], { submissionId: 'document-goal' }).completion;
    assert.equal(resultState(result), 'completed', JSON.stringify(result.snapshot?.execution?.quality));
    const execution = f.handle.snapshot().execution;
    assert.equal(execution.quality.phase, 'reviewed');
    assert.equal(execution.quality.rounds, repair ? 2 : 1);
    assert.equal(execution.harness.state, 'completed');
    assert.equal(reviews.length, repair ? 2 : 1, 'file delivery reaches independent semantic review');
    assert.ok(reviews.every(review => review.machineEvidence.deliverableCount === 1));
    assert.equal(workerCalls.length, repair ? 5 : 3);
    assert.equal(actions.length, 0);
    assert.equal(presentations.length, 1);
    assert.deepEqual(presentations[0].deliverables.map(file => [file.path, file.kind]), [[name, 'document']]);
    assert.equal(fs.readFileSync(path.join(f.cwd, name), 'utf8'), content);
    assert.equal(fs.existsSync(path.join(f.cwd, '.soduwork', 'delivery.json')), false,
      'ordinary file delivery does not require a model-authored manifest');
    const tools = f.handle.snapshot().tools;
    assert.equal(tools.filter(tool => tool.name === 'write').length, 1, 'repair must not rewrite correct bytes');
    assert.equal(tools.filter(tool => tool.name === 'read').length, repair ? 2 : 1);
    const final = f.handle.snapshot().messages.findLast(message => message.role === 'assistant');
    assert.match(messageText(final), /春天文档\.md/);
  });
}

test('a general Pi goal can deliver a visible result without files or engineering gates', { timeout: 20000 }, async t => {
  const goal = '计算 7 加 5。';
  const f = await fixture(t, goal, '结果等于12。');
  let workerCalls = 0, reviews = 0;
  f.reply(body => {
    const role = isolatedRole(body);
    if (role === 'review') { reviews++; return reviewReply(promptFacts(body), false); }
    if (role === 'present') return presentationReply(promptFacts(body));
    workerCalls++;
    return { text: '7 + 5 = 12。' };
  });
  const result = await f.handle.submit(goal).completion;
  assert.equal(resultState(result), 'completed');
  assert.equal(f.handle.snapshot().execution.harness.workKind, 'general');
  assert.equal(f.handle.snapshot().execution.quality.phase, 'reviewed');
  assert.equal(workerCalls, 1);
  assert.equal(reviews, 1);
  assert.equal(f.handle.snapshot().tools.length, 0);
});

test('a conversational Pi goal preserves its exact answer without tools or a document audit', { timeout: 20000 }, async t => {
  const goal = '用一句话回答用户。';
  const f = await fixture(t, goal, '只输出“你好。”');
  f.reply(() => ({ text: '你好。' }));
  const result = await f.handle.submit(goal).completion;
  assert.equal(resultState(result), 'completed');
  assert.equal(f.handle.snapshot().execution.quality.phase, 'reviewed');
  assert.equal(f.requests.length, 1);
  assert.equal(f.handle.snapshot().tools.length, 0);
  assert.equal(messageText(f.handle.snapshot().messages.findLast(message => message.role === 'assistant')), '你好。');
});
