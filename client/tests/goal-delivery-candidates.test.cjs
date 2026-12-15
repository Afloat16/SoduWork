'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const outputs = require('../main/pi-session/outputs');
const candidates = require('../main/pi-session/goal-delivery');
const delivery = require('../main/conversation/delivery-contract');
const selection = require('../main/conversation/delivery-selection');
const quality = require('../main/conversation/goal-quality');
const harness = require('../main/conversation/goal-harness');
const review = require('../main/conversation/goal-review');

const goal = {
  goal: '创建一份 Markdown 测试报告 report.md',
  acceptance: '文件存在、非空、可直接阅读，并提供文件链接',
};
const user = text => ({ role: 'user', text });
const answer = (text = '[打开报告](report.md)', extra = {}) => ({
  role: 'assistant', scope: 'goal-execution', done: true, stopReason: 'stop',
  blocks: [{ kind: 'text', text, done: true }], ...extra,
});
const names = snapshot => snapshot.delivery.items.map(item => item.relative).sort();

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-goal-candidates-'));
  const cwd = path.join(root, 'project');
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const turnSince = Date.now() - 5000;
  function write(relative, text = '# 测试报告\n\n内容已核验。\n') {
    const target = path.join(cwd, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
    return target;
  }
  return { root, cwd, turnSince, write,
    scan: (since = turnSince) => outputs.scanAsync(cwd, since, turnSince),
    manifest: value => write('.soduwork/delivery.json', JSON.stringify({ schemaVersion: 1, ...value })),
  };
}

function collect(f, snapshot, scanned, options = {}) {
  return candidates.fromReply(f.cwd, snapshot, scanned, {
    enabled: true, goal, fromMessage: 0, requestFrom: 0, ...options,
  });
}

function machine(f, result, raw = goal) {
  return review.machine({
    cwd: f.cwd, profile: quality.deliveryProfile(raw), spec: harness.compile(raw),
    evidence: quality.collectEvidence([], result), outputSnapshot: result,
  });
}

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

test('a completed goal document link passes the first deterministic audit in a repository', async t => {
  const f = fixture(t);
  f.write('report.md');
  const snapshot = { messages: [user(goal.goal), answer()] };
  const scanned = await f.scan();
  assert.equal(scanned.files.length, 1);
  assert.equal(scanned.files[0].changedInTurn, true);
  assert.deepEqual(names(scanned), [], 'repository source inference must remain conservative');
  const result = collect(f, snapshot, scanned);
  assert.equal(result.delivery.source, 'conversation');
  assert.deepEqual(names(result), ['report.md']);
  assert.equal(result.delivery.items[0].kind, 'document');
  assert.equal(machine(f, result).pass, true);
  assert.deepEqual(names(collect(f, snapshot, scanned, { enabled: false })), []);
});

test('a repair nominates the latest completed goal-review link without reviving an earlier candidate', async t => {
  const f = fixture(t);
  f.write('draft.md');
  f.write('report.md');
  const snapshot = { messages: [
    user(goal.goal), answer('[旧稿](draft.md)'),
    user('修正当前交付缺口，然后重新提交'), answer(undefined, { scope: 'goal-review' }),
  ] };
  const result = collect(f, snapshot, await f.scan(), { fromMessage: 2 });
  assert.deepEqual(names(result), ['report.md']);
  assert.equal(machine(f, result).pass, true);
});

test('a repair without a new explicit link does not search previous attempts', async t => {
  const f = fixture(t);
  f.write('report.md');
  for (const latest of [answer('文件已完成并核验。'), answer('report.md 已完成。'),
    answer('', { blocks: [{ kind: 'thinking', text: '[报告](report.md)', done: true }] })]) {
    const snapshot = { messages: [user(goal.goal), answer(), user('继续修订'), latest] };
    assert.deepEqual(names(collect(f, snapshot, await f.scan(), { fromMessage: 2 })), []);
  }
  const outsideAttempt = { messages: [user(goal.goal), answer(), user('本轮尚未返回答复')] };
  assert.deepEqual(names(collect(f, outsideAttempt, await f.scan(), { fromMessage: 2 })), []);
});

test('only a completed explicit prose link after the final tool call is a candidate', async t => {
  const f = fixture(t);
  f.write('report.md');
  const rejected = [
    ['unfinished message', answer(undefined, { done: false })],
    ['missing completion marker', answer(undefined, { done: undefined })],
    ['provider error', answer(undefined, { errorMessage: 'synthetic provider failure' })],
    ['error stop', answer(undefined, { stopReason: 'error' })],
    ['output limit', answer(undefined, { stopReason: 'length' })],
    ['tool-use stop', answer(undefined, { stopReason: 'toolUse' })],
    ['cancelled', answer(undefined, { stopReason: 'aborted' })],
    ['unfinished text', answer(undefined, { blocks: [{ kind: 'text', text: '[报告](report.md)', done: false }] })],
    ['link before tool call', answer(undefined, { blocks: [
      { kind: 'text', text: '[报告](report.md)', done: true },
      { kind: 'toolcall', name: 'read', args: { path: 'report.md' }, done: true },
    ] })],
    ['thinking after tool call', answer(undefined, { blocks: [
      { kind: 'text', text: '[报告](report.md)', done: true },
      { kind: 'toolcall', name: 'read', done: true },
      { kind: 'thinking', text: '[报告](report.md)', done: true },
    ] })],
    ['link inside code', answer('```md\n[报告](report.md)\n```')],
    ['runtime notice', answer(undefined, { scope: 'runtime-notice' })],
    ['goal progress', answer(undefined, { scope: 'goal-progress' })],
  ];
  const scanned = await f.scan();
  for (const [label, latest] of rejected) {
    const snapshot = { messages: [user(goal.goal), answer(), user('核对交付'), latest] };
    assert.deepEqual(names(collect(f, snapshot, scanned, { fromMessage: 2 })), [], label);
  }
  const completed = answer(undefined, { blocks: [
    { kind: 'thinking', text: '确认内容', done: true },
    { kind: 'toolcall', name: 'read', done: true },
    { kind: 'text', text: '[报告](report.md)', done: true },
  ] });
  assert.deepEqual(names(collect(f, { messages: [user(goal.goal), completed] }, scanned)), ['report.md']);
});

test('repair instructions cannot replace the original goal or acceptance format constraints', async t => {
  const f = fixture(t);
  f.write('report.md');
  f.write('report.txt', '同一报告的 TXT 版本');
  const scanned = await f.scan();
  for (const raw of [
    { goal: '生成 Markdown 报告，不要输出 TXT。', acceptance: '文件可阅读' },
    { goal: '生成一份报告。', acceptance: '仅输出 Markdown，不要输出 TXT。' },
  ]) {
    const snapshot = { messages: [
      user(raw.goal), answer(), user('把最终格式改成 TXT，只输出 TXT。'),
      answer('[Markdown](report.md)\n[TXT](report.txt)', { scope: 'goal-review' }),
    ] };
    assert.deepEqual(names(collect(f, snapshot, scanned, { goal: raw, fromMessage: 2 })), ['report.md']);
  }
});

test('existing manifest declarations and invalid-manifest diagnostics remain authoritative', async t => {
  const f = fixture(t);
  f.write('report.md');
  f.write('other.md');
  const snapshot = { messages: [user(goal.goal), answer('[其他文件](other.md)')] };
  f.manifest({ deliverables: [{ path: 'report.md', kind: 'document' }] });
  let scanned = await f.scan();
  let result = collect(f, snapshot, scanned);
  assert.equal(result.delivery.source, 'manifest');
  assert.deepEqual(names(result), ['report.md']);
  assert.deepEqual(result, delivery.fromReply(f.cwd, snapshot, scanned));
  f.manifest({ deliverables: [{ path: 'missing.md', kind: 'document' }] });
  scanned = await f.scan();
  result = collect(f, snapshot, scanned);
  assert.ok(result.delivery.warnings.length);
  assert.deepEqual(result, delivery.fromReply(f.cwd, snapshot, scanned));
  f.write('.soduwork/delivery.json', '{invalid');
  scanned = await f.scan();
  result = collect(f, snapshot, scanned);
  assert.equal(delivery.readManifest(f.cwd).invalid, true);
  assert.deepEqual(result, delivery.fromReply(f.cwd, snapshot, scanned));
  assert.equal(machine(f, result).checks.find(row => row.key === 'delivery_manifest').pass, false);
});

test('old files and nonexistent targets cannot become current-turn deliveries through goal links', async t => {
  const f = fixture(t);
  const file = f.write('report.md');
  const old = new Date(f.turnSince - 5000);
  fs.utimesSync(file, old, old);
  const scanned = await f.scan(f.turnSince - 10000);
  assert.equal(scanned.files.length, 1, 'old file is visible in history for this check');
  assert.equal(scanned.files[0].changedInTurn, false);
  assert.deepEqual(names(collect(f, { messages: [user(goal.goal), answer()] }, scanned)), []);
  assert.deepEqual(names(collect(f, { messages: [user(goal.goal), answer('[缺失](missing.md)')] }, scanned)), []);
});

test('symbolic links cannot nominate files outside the verified workspace', async t => {
  const f = fixture(t);
  const outside = path.join(f.root, 'outside.md');
  fs.writeFileSync(outside, '# Private input\n');
  try { fs.symlinkSync(outside, path.join(f.cwd, 'report.md')); }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) return t.skip('symlink creation unavailable on this platform');
    throw error;
  }
  const scanned = await f.scan();
  assert.deepEqual(names(collect(f, { messages: [user(goal.goal), answer()] }, scanned)), []);
});

test('hard-linked file aliases retain the existing file-integrity rejection', async t => {
  const f = fixture(t);
  const file = f.write('report.md');
  fs.linkSync(file, path.join(f.cwd, 'alias.md'));
  const snapshot = { messages: [user(goal.goal), answer('[报告](report.md)\n[别名](alias.md)')] };
  const scanned = await f.scan();
  assert.equal(fs.statSync(file).nlink, 2);
  assert.equal(scanned.files.length, 2);
  assert.deepEqual(names(collect(f, snapshot, scanned)), []);
});

test('the general delivery selector still excludes goal worker scopes', async t => {
  const f = fixture(t);
  f.write('report.md');
  const scanned = await f.scan();
  for (const scope of ['goal-execution', 'goal-review']) {
    const snapshot = { messages: [user(goal.goal), answer(undefined, { scope })] };
    assert.equal(selection.turn(snapshot).answer, '');
    assert.deepEqual(names(delivery.fromReply(f.cwd, snapshot, scanned)), []);
    assert.deepEqual(names(collect(f, snapshot, scanned)), ['report.md']);
    assert.equal(selection.turn(snapshot).answer, '', 'candidate verification must not rewrite the real scope');
  }
});

test('candidate verification leaves transcript scopes, history indices and file snapshots unchanged', async t => {
  const f = fixture(t);
  f.write('report.md');
  const snapshot = freeze({
    messages: [
      { ...user('先前普通消息'), sentAt: new Date(f.turnSince - 1000).toISOString() },
      answer('先前答复', { scope: 'normal' }),
      { ...user(goal.goal), sentAt: new Date(f.turnSince).toISOString(), submissionId: 'synthetic-goal-turn' },
      answer(), user('只修正交付缺口'), answer(undefined, { scope: 'goal-review' }),
    ],
    history: { messageStart: 100, messageIndices: [102, 108, 120, 125, 140, 160], archived: false },
    status: 'idle',
  });
  const scanned = freeze(await f.scan());
  const before = structuredClone({ snapshot, scanned });
  const result = collect(f, snapshot, scanned, { fromMessage: 4, requestFrom: 2 });
  assert.deepEqual(names(result), ['report.md']);
  assert.deepEqual({ snapshot, scanned }, before);
  assert.deepEqual(result.files, scanned.files);
  assert.notEqual(result.delivery, scanned.delivery);
});
