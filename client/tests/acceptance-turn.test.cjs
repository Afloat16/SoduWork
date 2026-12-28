const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prepare } = require('../main/pi-session/acceptance-turn');
test.beforeEach(() => require('../main/native-locale.cjs').setLocale('zh-CN'));

function fixture(t, overrides = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance-turn-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const context = { task: { id: 't', title: '作文', note: '写一篇400字作文' },
    approvalId: 'approval', artifactVersionId: 'v1', requirementVersion: 2,
    criteria: [{ id: 'c1', label: '字数400字' }], evidence: [{ id: 'file-a' }],
    attachmentIds: ['file-a'], canDecide: true, ...overrides };
  const calls = [], notices = [];
  const runtime = { handle: { cwd, sessionId: 'chat', adapterId: 'pi',
    appendTaskMessage: (...args) => notices.push(args) } };
  const request = async (identity, route, body) => {
    calls.push({ route, body });
    return body ? { ok: true, verdict: body.report.verdict === 'approve' ? 'approved' : 'rejected', closed: true } : context;
  };
  return { context, calls, notices, runtime, request, cwd };
}

test('a version replaced between opening the draft and sending cannot become its review target', async t => {
  const f = fixture(t, { artifactVersionId: 'v2' });
  await assert.rejects(prepare({ taskId: 't', identity: {}, runtime: f.runtime, request: f.request,
    requested: { acceptanceMode: 'auto', approvalId: 'approval', acceptanceArtifactVersionId: 'v1' } }), /版本已变化/);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.notices, []);
  assert.deepEqual(fs.readdirSync(f.cwd), []);
});

test('automatic review never paints success on invalid HTTP receipts and concurrent completions share one write', async t => {
  const http = require('node:http');
  const f = fixture(t), bodies = [];
  let response;
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify(f.context));
    let data = '';
    for await (const chunk of req) data += chunk;
    bodies.push(JSON.parse(data));
    res.writeHead(response.status || 200, {'Content-Type':'application/json'});
    res.end(response.body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const identity = { hub: 'http://127.0.0.1:' + server.address().port };
  const turn = await prepare({identity, taskId:'t', runtime:f.runtime, requested:{acceptanceMode:'auto'},
    request:require('../main/pi-session/task-input').request});
  await turn.beforeTurn();
  const report = JSON.stringify({verdict:'approve', summary:'Checked', checks:[
    {criterion:'c1',result:'pass',evidence:'Read the submitted file'}]});
  fs.writeFileSync(turn.reportPath, report);
  for (response of [{status:403,body:'{}'}, {status:409,body:'{}'}, {body:'{"ok":false}'},
    {body:'null'}, {body:'{'}, {body:'{"ok":true}'}]) {
    await assert.rejects(turn.afterTurn('completed'));
    assert.equal(f.notices.length, 0);
  }
  assert.equal(bodies.length,6);
  response = {body:'{"ok":true,"verdict":"approved","closed":true}'};
  const results = await Promise.all([turn.afterTurn('completed'), turn.afterTurn('completed')]);
  assert.ok(results.every(row => row.closed));
  assert.equal(bodies.length,7);
  assert.equal(f.notices.length,1);
  assert.equal(f.notices[0][4],'acceptance-result:v1:approve');
  assert.equal(fs.readFileSync(turn.reportPath,'utf8'),report);
});

test('a failed archive append retries the acknowledged report without applying a different file', async t => {
  const f = fixture(t);
  const append = f.runtime.handle.appendTaskMessage;
  const turn = await prepare({identity:{},taskId:'t',runtime:f.runtime,request:f.request,requested:{acceptanceMode:'auto'}});
  const report = {verdict:'approve',summary:'Original receipt',checks:[{criterion:'c1',result:'pass',evidence:'Read file'}]};
  fs.writeFileSync(turn.reportPath, JSON.stringify(report));
  f.runtime.handle.appendTaskMessage = async () => {throw Error('Archive unavailable');};
  await assert.rejects(turn.afterTurn('completed'), /Archive unavailable/);
  fs.writeFileSync(turn.reportPath, JSON.stringify({...report,summary:'Later edit'}));
  f.runtime.handle.appendTaskMessage = append;
  await Promise.all([turn.afterTurn('completed'),turn.afterTurn('completed')]);
  assert.equal(f.calls.filter(call => call.body).length,1);
  assert.equal(f.notices.length,1);
  assert.match(f.notices[0][1],/Original receipt/);
  assert.doesNotMatch(f.notices[0][1],/Later edit/);
});

test('an account switch before submission or during the response cannot publish a receipt to another user', async t => {
  for (const phase of ['before', 'during']) {
    const f = fixture(t);
    const identity = {hub:'local',clientId:'client',session:'first'};
    let current = identity;
    f.runtime.identityOf = async () => current;
    const change = () => { current = {...identity,session:'second'}; };
    const turn = await prepare({identity, taskId:'t', runtime:f.runtime, requested:{acceptanceMode:'auto'},
      request:async (...args) => {
        const reply = await f.request(...args);
        if (args[2] && phase === 'during') change();
        return reply;
      }});
    await turn.beforeTurn();
    fs.writeFileSync(turn.reportPath, JSON.stringify({verdict:'approve',summary:'Checked',
      checks:[{criterion:'c1',result:'pass',evidence:'Read file'}]}));
    if (phase === 'before') change();
    await assert.rejects(turn.afterTurn('completed'), /账号|登录/);
    assert.equal(f.calls.filter(row => row.body).length, phase === 'before' ? 0 : 1);
    assert.deepEqual(f.notices, []);
  }
});

test('a conflicting concurrent decision cannot produce a contradictory automatic result', async t => {
  for (const verdict of ['approve','reject']) {
    const f = fixture(t);
    const turn = await prepare({identity:{},taskId:'t',runtime:f.runtime,requested:{acceptanceMode:'auto'},
      request:async (...args) => args[2] ? {ok:true,already:true,verdict:verdict === 'reject' ? 'approved' : 'rejected'} : f.request(...args)});
    fs.writeFileSync(turn.reportPath, JSON.stringify({verdict,summary:'Checked',checks:[
      {criterion:'c1',result:verdict === 'approve' ? 'pass' : 'fail',evidence:'Read file'}]}));
    await assert.rejects(turn.afterTurn('completed'), /回执/);
    assert.deepEqual(f.notices, []);
  }
});

function reviewTimeline() {
  return { schemaVersion: 1, revision: 'timeline-v1', executionContextIncluded: true, rows: [
    { kind: 'requirement', at: null, text: 'Original target: 400 words.' },
    { kind: 'supplement', at: '2026-11-15T01:00:00Z', text: 'Updated target: 200 words.' },
    { kind: 'rework', at: '2026-11-15T02:00:00Z', text: 'Returned for revision: 300 words.' },
    { kind: 'supplement', at: '2026-11-15T03:00:00Z', text: 'Latest target: 250 words.' },
  ] };
}

for (const mode of ['manual', 'auto']) test(`${mode} review includes supplemental and rejection history without promoting the generated draft`, async t => {
  const f = fixture(t, { requirementTimeline: reviewTimeline(), requirementTimelineRevision: 'timeline-v1' });
  const draft = '【自动验收】\nOriginal target: 400 words.';
  const turn = await prepare({ identity: {}, taskId: 't', instruction: draft,
    requested: { acceptanceMode: mode, acceptanceDraft: draft, acceptanceInstruction: 'Check spelling.' },
    runtime: f.runtime, request: f.request });
  for (const text of ['Original target: 400', 'Updated target: 200', 'Returned for revision: 300', 'Latest target: 250']) {
    assert.ok(turn.text.includes(text), text);
    assert.ok(turn.displayText.includes(text), text);
  }
  assert.match(turn.text, /真实记录时间最新/);
  assert.equal(turn.text.split('Original target: 400').length - 1, 1);
  assert.match(turn.text, /本轮验收人新增说明.*\nCheck spelling/);
  assert.match(turn.text, /保持原验收标准的 criterion 编号/);
  await turn.beforeTurn();
  if (mode === 'auto') {
    fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'approve', summary: 'Checked the latest target',
      checks: [{ criterion: 'c1', result: 'pass', evidence: 'Latest supplemental target from 03:00 is 250 words; counted 250.' }] }));
    await turn.afterTurn('completed');
    assert.equal(f.calls.find(c => c.body).body.requirementTimelineRevision, 'timeline-v1');
    assert.doesNotMatch(JSON.stringify(f.calls.find(c => c.body).body), /local:model|apiKey|requirementTimeline":/);
  }
});

test('queued and completed analysis reject changed supplemental history even when artifact and requirement versions stay unchanged', async t => {
  const f = fixture(t, { requirementTimeline: reviewTimeline(), requirementTimelineRevision: 'timeline-v1' });
  const turn = await prepare({ identity: {}, taskId: 't', runtime: f.runtime, request: f.request });
  f.context.requirementTimeline.rows.push({ kind: 'rework', at: '2026-11-15T04:00:00Z', text: 'A later correction.' });
  await assert.rejects(turn.beforeTurn(), /补充说明或退回意见/);
  await assert.rejects(turn.afterTurn('completed', {}), /补充说明或退回意见/);
  assert.equal(f.notices.length, 0);
  assert.ok(f.calls.every(c => !c.body));
});

test('incomplete or mismatched history packets cannot silently fall back to the original requirement', async t => {
  for (const timeline of [{ schemaVersion: 2, rows: [] }, { ...reviewTimeline(), revision: 'different' }]) {
    const f = fixture(t, { requirementTimeline: timeline, requirementTimelineRevision: 'timeline-v1' });
    await assert.rejects(prepare({ identity: {}, taskId: 't', runtime: f.runtime, request: f.request }), /格式或版本不完整/);
    assert.ok(f.calls.every(c => !c.body));
  }
});

test('prompt compaction preserves every supplemental record or rejects instead of dropping conflicting requirements', async t => {
  const timeline = reviewTimeline();
  timeline.rows[1].text = 'EARLY-SUPPLEMENT-' + 'x'.repeat(7000) + '-SUPPLEMENT-END';
  const f = fixture(t, { requirementTimeline: timeline, requirementTimelineRevision: timeline.revision,
    artifact: { manifest: 'Large delivery manifest '.repeat(4000) } });
  const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
    runtime: f.runtime, request: f.request });
  assert.ok(turn.text.includes(timeline.rows[1].text));
  assert.ok(turn.text.includes('Latest target: 250 words.'));
  assert.ok(turn.text.length <= 50000);
  timeline.rows[1].text = 'x'.repeat(51000) + 'Latest critical sentence.';
  await assert.rejects(prepare({ identity: {}, taskId: 't', runtime: f.runtime, request: f.request }), /超过.*限制/);
  assert.ok(f.calls.every(c => !c.body));
});

test('人工分析使用验收提示与固定版本，完成后不提交决策或执行原需求', async t => {
  const f = fixture(t);
  const turn = await prepare({ identity: {}, taskId: 't', instruction: '检查文风',
    requested: {}, runtime: f.runtime, request: f.request });
  assert.match(turn.text, /验收分析/); assert.match(turn.text, /检查文风/);
  assert.match(turn.text, /不.*重新执行|不要.*重新执行/);
  assert.match(turn.text, /交付成果/);
  assert.match(turn.text, /验收确认卡/);
  assert.deepEqual(turn.attachmentIds, ['file-a']);
  assert.equal(typeof turn.afterTurn, 'function');
  await turn.afterTurn('stopped');
  assert.equal(f.notices.length, 0);
  assert.ok(f.calls.every(c => !c.body));
});

test('自动验收仅在本轮成功并提供完整报告后提交当前固定版本', async t => {
  const f = fixture(t);
  const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
    runtime: f.runtime, request: f.request });
  assert.match(turn.text, /字数400字/);
  await turn.beforeTurn();
  fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'approve', summary: '正文共400字',
    checks: [{ criterion: 'c1', result: 'pass', evidence: '结果.md正文400字，按汉字统计' }] }));
  await turn.afterTurn('completed');
  const post = f.calls.find(c => c.body);
  assert.equal(post.route, '/tasks/t/auto-review');
  assert.equal(post.body.artifactVersionId, 'v1');
  assert.equal(post.body.requirementVersion, 2);
  assert.equal(post.body.execution.conversationId, 'chat');
  assert.equal(post.body.report.checks[0].criterion, 'c1');
  assert.match(f.notices[0][1], /验收通过/);
  assert.match(f.notices[0][1], /字数400字/);
  assert.doesNotMatch(f.notices[0][1], /c1:/);
});

test('automatic review offers bound evidence references to the model and retains them in the report', async t => {
  const ref = { kind: 'file', ref: 'file-a', fingerprint: 'a'.repeat(64) };
  const f = fixture(t, { evidenceRefOptions: [ref] });
  const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
    runtime: f.runtime, request: f.request });
  assert.match(turn.text, /evidenceRefs/);
  assert.ok(turn.text.includes(ref.fingerprint));
  assert.doesNotMatch(turn.displayText, /evidenceRefs|fingerprint|file-a/);
  const refs = [{ ...ref, note: 'Checked the fixed file contents' }];
  fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'approve', summary: 'Counted 400 words',
    checks: [{ criterion: 'c1', result: 'pass', evidence: 'Read the entire file and counted 400 words', evidenceRefs: refs }] }));
  await turn.afterTurn('completed');
  assert.deepEqual(f.calls.find(call => call.body).body.report.checks[0].evidenceRefs, refs);
  assert.ok(turn.text.includes('"evidenceRefs": [\n        {\n          "kind": "file"'));
  assert.match(turn.text, /不要填附件 ID 字符串/);
  assert.match(turn.text, /不要给 ref 增加 artifact: 前缀或 :files 后缀/);
});

test('artifact-wrapped attachment refs normalize only to the exact current fixed choice', async t => {
  const id = '00000000-0000-4000-8000-000000000001';
  const ref = { kind: 'file', ref: id, fingerprint: 'a'.repeat(64) };
  const f = fixture(t, { attachmentIds: [id], attachments: [{ id, filename: '春天短文.html' }], evidenceRefOptions: [ref] });
  const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
    runtime: f.runtime, request: f.request });
  fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'approve', summary: '已核验', checks: [{
    criterion: 'c1', result: 'pass', evidence: '已读取成果',
    evidenceRefs: [{ ...ref, ref: 'artifact:' + id + ':files' }],
  }] }));
  await turn.afterTurn('completed');
  assert.deepEqual(f.calls.find(call => call.body).body.report.checks[0].evidenceRefs, [ref]);
});

test('legacy attachment-ID strings become the unique Hub-issued fixed-version references for every criterion', async t => {
  const id = '00000000-0000-4000-8000-000000000001';
  const ref = { kind: 'file', ref: id, fingerprint: 'a'.repeat(64) };
  const criteria = ['主题', '年级', '字数'].map((label, index) => ({ id: 'c' + index, label }));
  const f = fixture(t, { criteria, attachmentIds: [id],
    attachments: [{ id, filename: '春天短文.html', evidenceMeta: { sha256: ref.fingerprint }, size: 100 }],
    evidenceRefOptions: [ref] });
  const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
    runtime: f.runtime, request: f.request });
  const report = { verdict: 'approve', summary: '已逐项读取固定的春天短文', checks: criteria.map(criterion => ({
    criterion: criterion.id, result: 'pass', evidence: '已读取 HTML 正文并逐项核对', evidenceRefs: [id] })) };
  fs.writeFileSync(turn.reportPath, JSON.stringify(report));
  await turn.afterTurn('completed');
  const posted = f.calls.filter(call => call.body);
  assert.equal(posted.length, 1);
  for (const check of posted[0].body.report.checks) assert.deepEqual(check.evidenceRefs, [ref]);
  assert.equal(posted[0].body.artifactVersionId, 'v1');
  assert.equal(posted[0].body.approvalId, 'approval');
  assert.deepEqual(JSON.parse(fs.readFileSync(turn.reportPath, 'utf8')), report, 'keep the original model report auditable');
  assert.match(f.notices[0][1], /验收通过/);
});

test('legacy strings cannot cite unknown, optional, input, ambiguous or other-version attachments', async t => {
  const ref = { kind: 'file', ref: 'fixed-file', fingerprint: 'a'.repeat(64) };
  const cases = [
    { value: 'unknown-file' },
    { value: 'old-file', optionalAttachments: [{ id: 'old-file', role: 'output' }] },
    { value: 'input-file', optionalAttachments: [{ id: 'input-file', role: 'input' }],
      evidenceRefOptions: [ref, { ...ref, ref: 'input-file' }] },
    { value: 'process-file', optionalAttachments: [{ id: 'process-file', role: 'process' }],
      evidenceRefOptions: [ref, { ...ref, ref: 'process-file' }] },
    { value: 'fixed-file', evidenceRefOptions: [] },
    { value: 'fixed-file', attachmentIds: ['another-file'] },
    { value: 'fixed-file', evidenceRefOptions: [ref, { ...ref }] },
    { value: 'fixed-file', evidenceRefOptions: [ref, { ...ref, kind: 'image' }] },
    { value: 'fixed-file', evidenceRefOptions: [ref, { ...ref, fingerprint: 'b'.repeat(64) }] },
    { value: 'fixed-file', attachments: [{ id: 'fixed-file' }, { id: 'fixed-file' }] },
    { value: 'artifact:old-version:files', evidenceRefOptions: [{ ...ref, ref: 'artifact:v1:files' }] },
  ];
  for (const { value, ...overrides } of cases) {
    const f = fixture(t, { attachments: [{ id: 'fixed-file' }], attachmentIds: ['fixed-file'], evidenceRefOptions: [ref], ...overrides });
    const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
      runtime: f.runtime, request: f.request });
    fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'approve', summary: '已核验',
      checks: [{ criterion: 'c1', result: 'pass', evidence: '已读取成果', evidenceRefs: [value] }] }));
    await assert.rejects(turn.afterTurn('completed'), error => error.code === 'INVALID_ACCEPTANCE_EVIDENCE_REF' &&
      error.checkIndex === 0 && error.refIndex === 0);
    assert.ok(f.calls.every(call => !call.body), value);
    assert.equal(f.notices.length, 0);
  }
});

test('object references are checked against the fixed choices before submission and invalid values are never discarded', async t => {
  const ref = { kind: 'file', ref: 'fixed-file', fingerprint: 'a'.repeat(64) };
  const cases = [
    null, ['fixed-file', 'fixed-file'], [{ ...ref, ref: 'old-file' }],
    [{ ...ref, fingerprint: 'b'.repeat(64) }], [{ ...ref, fingerprint: 'sha256:wrong' }],
    [{ ...ref, kind: 'text' }], [{ ...ref, extra: 'not allowed' }],
    [{ ...ref, note: 'x'.repeat(1001) }], [ref, ref],
  ];
  for (const refs of cases) {
    const f = fixture(t, { attachments: [{ id: 'fixed-file' }], attachmentIds: ['fixed-file'], evidenceRefOptions: [ref] });
    const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
      runtime: f.runtime, request: f.request });
    fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'approve', summary: '已核验',
      checks: [{ criterion: 'c1', result: 'pass', evidence: '已读取成果', evidenceRefs: refs }] }));
    const refIndex = Array.isArray(refs) ? refs.length > 1 ? 1 : 0 : undefined;
    await assert.rejects(turn.afterTurn('completed'), error => error.code === 'INVALID_ACCEPTANCE_EVIDENCE_REF' &&
      error.checkIndex === 0 && error.refIndex === refIndex);
    assert.ok(f.calls.every(call => !call.body));
    assert.equal(f.notices.length, 0);
  }
});

test('omitted and empty references remain compatible with a Hub that does not issue citation choices', async t => {
  for (const refs of [undefined, []]) {
    const f = fixture(t);
    const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
      runtime: f.runtime, request: f.request });
    fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'approve', summary: '已核验',
      checks: [{ criterion: 'c1', result: 'pass', evidence: '已读取成果',
        ...(refs ? { evidenceRefs: refs } : {}) }] }));
    await turn.afterTurn('completed');
    assert.deepEqual(f.calls.find(call => call.body).body.report.checks[0].evidenceRefs, refs);
  }
});

test('fixed text and commit object references do not require inventing an attachment mapping', async t => {
  for (const ref of [
    { kind: 'text', ref: 'artifact:v1:text', fingerprint: 'a'.repeat(64) },
    { kind: 'commit', ref: 'artifact:v1:commit', fingerprint: 'b'.repeat(40) },
  ]) {
    const f = fixture(t, { evidenceRefOptions: [ref] });
    const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
      runtime: f.runtime, request: f.request });
    const cited = { ...ref, note: '  已读取并核验固定版本  ' };
    fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'approve', summary: '已核验',
      checks: [{ criterion: 'c1', result: 'pass', evidence: '已读取成果', evidenceRefs: [cited] }] }));
    await turn.afterTurn('completed');
    assert.deepEqual(f.calls.find(call => call.body).body.report.checks[0].evidenceRefs, [cited]);
  }
});

test('citation limits match the Hub and duplicate mixed string/object references are rejected', () => {
  const { normalizeReport } = require('../main/pi-session/acceptance-evidence-refs.cjs');
  const options = Array.from({ length: 21 }, (_, index) => ({
    kind: 'file', ref: 'file-' + index, fingerprint: 'a'.repeat(64) }));
  const context = { options, attachmentIds: options.map(item => item.ref) };
  const check = refs => ({ criterion: 'c1', result: 'pass', evidence: '已逐项核验', evidenceRefs: refs });
  const report = checks => ({ verdict: 'approve', summary: '已核验', checks });
  assert.throws(() => normalizeReport(report([check(options)]), context), /最多引用 20 条/);
  assert.throws(() => normalizeReport(report([check(['file-0', options[0]])]), context), /重复引用/);
  const checks = Array.from({ length: 10 }, () => check(options.slice(0, 20)));
  assert.equal(normalizeReport(report(checks), context).checks.length, 10);
  assert.throws(() => normalizeReport(report([...checks, check([options[0]])]), context), /总数超过 200 条/);
});

test('start rechecks detached snapshots of versions, permission, attachment membership and citation fingerprints', async t => {
  for (const change of ['artifact', 'approval', 'permission', 'attachment', 'fingerprint']) {
    const ref = { kind: 'file', ref: 'fixed-file', fingerprint: 'a'.repeat(64) };
    const f = fixture(t, { attachments: [{ id: 'fixed-file' }], attachmentIds: ['fixed-file'], evidenceRefOptions: [ref] });
    const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
      runtime: f.runtime, request: f.request });
    await turn.beforeTurn();
    fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'approve', summary: '已核验',
      checks: [{ criterion: 'c1', result: 'pass', evidence: '已读取成果', evidenceRefs: ['fixed-file'] }] }));
    if (change === 'artifact') f.context.artifactVersionId = 'v2';
    if (change === 'approval') f.context.approvalId = 'approval-2';
    if (change === 'permission') f.context.canDecide = false;
    if (change === 'attachment') f.context.attachments[0].id = 'replacement-file';
    if (change === 'fingerprint') f.context.evidenceRefOptions[0].fingerprint = 'b'.repeat(64);
    await assert.rejects(turn.beforeTurn(), /版本已变化|权限已变化/);
    assert.ok(f.calls.every(call => !call.body), change);
    assert.equal(f.notices.length, 0);
  }
});

test('a committed acceptance with a lost response retries the same normalized report without rerunning or requiring a pending gate', async t => {
  const ref = { kind: 'file', ref: 'fixed-file', fingerprint: 'a'.repeat(64) };
  const f = fixture(t, { attachments: [{ id: ref.ref }], attachmentIds: [ref.ref], evidenceRefOptions: [ref] });
  let committed;
  const request = async (identity, route, body) => {
    if (!body) return f.request(identity, route, body);
    f.calls.push({ route, body });
    assert.equal(route, '/tasks/t/auto-review');
    if (!committed) {
      committed = structuredClone(body);
      f.context.canDecide = false;
      f.context.evidenceRefOptions[0].fingerprint = 'b'.repeat(64);
      f.context.attachments[0].id = 'another-file';
      throw Error('acceptance response lost');
    }
    assert.deepEqual(body, committed, 'retry preserves the prepared fixed version and normalized report');
    return { ok: true, already: true, verdict: 'approved', closed: true };
  };
  const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
    runtime: f.runtime, request });
  await turn.beforeTurn();
  const reads = f.calls.length;
  fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'approve', summary: '已核验',
    checks: [{ criterion: 'c1', result: 'pass', evidence: '已读取成果', evidenceRefs: ['fixed-file'] }] }));
  await assert.rejects(turn.afterTurn('completed'), /response lost/);
  assert.equal(f.notices.length, 0);
  const reply = await turn.afterTurn('completed');
  assert.equal(reply.already, true);
  assert.equal(f.calls.filter(call => !call.body).length, reads, 'the Hub owns locked final validation and idempotency');
  assert.deepEqual(committed.report.checks[0].evidenceRefs,
    [{ kind: 'file', ref: 'fixed-file', fingerprint: 'a'.repeat(64) }]);
  assert.equal(f.notices.length, 1);
  await turn.afterTurn('completed');
  assert.equal(f.calls.filter(call => call.body).length, 2, 'the confirmed receipt is not sent twice');
});

function writeEvidenceReport(turn, refs, criteria = [{ id:'c1' }]) {
  const report = { verdict:'approve', summary:'Read and checked the frozen delivery', checks:criteria.map(item => ({
    criterion:item.id, result:'pass', evidence:'Read the submitted file and checked the requested result', evidenceRefs:refs,
  })) };
  fs.writeFileSync(turn.reportPath, JSON.stringify(report));
  return report;
}

for (const kind of ['file', 'image']) test(`a legacy ${kind} attachment ID becomes its exact frozen evidence reference`, async t => {
  const ref = { kind, ref:'file-a', fingerprint:'a'.repeat(64) };
  const f = fixture(t, { evidenceRefOptions:[ref] });
  const turn = await prepare({ identity:{}, taskId:'t', requested:{acceptanceMode:'auto'}, runtime:f.runtime, request:f.request });
  await turn.beforeTurn();
  const original = writeEvidenceReport(turn, ['file-a']);
  await turn.afterTurn('completed');
  const report = f.calls.find(call => call.body).body.report;
  assert.deepEqual(report.checks[0].evidenceRefs, [ref]);
  assert.equal(report.checks[0].evidence, original.checks[0].evidence);
  assert.deepEqual(JSON.parse(fs.readFileSync(turn.reportPath, 'utf8')), original, 'normalization leaves the source report unchanged');
});

test('mixed legacy and structured references retain valid notes and current version binding', async t => {
  const attachment = { kind:'file', ref:'file-a', fingerprint:'a'.repeat(64) };
  const text = { kind:'text', ref:'artifact:v1:text', fingerprint:'b'.repeat(64) };
  const f = fixture(t, { evidenceRefOptions:[attachment, text] });
  const turn = await prepare({ identity:{}, taskId:'t', requested:{acceptanceMode:'auto'}, runtime:f.runtime, request:f.request });
  // The Hub counts Unicode characters, including non-BMP notes, before trimming.
  writeEvidenceReport(turn, ['file-a', { ...text, ref:'  '+text.ref+'  ', note:'🔎'.repeat(1000) }]);
  await turn.afterTurn('completed');
  const submitted = f.calls.find(call => call.body).body;
  assert.equal(submitted.artifactVersionId, 'v1');
  assert.deepEqual(submitted.report.checks[0].evidenceRefs, [attachment, { ...text, ref:'  '+text.ref+'  ', note:'🔎'.repeat(1000) }]);
});

test('legacy evidence IDs cannot guess a filename, optional input, ambiguous kind or missing fingerprint', async t => {
  const ref = { kind:'file', ref:'file-a', fingerprint:'a'.repeat(64) };
  for (const [label, value, overrides] of [
    ['unknown', 'other-file', {evidenceRefOptions:[ref]}],
    ['filename', 'report.md', {evidenceRefOptions:[ref], attachments:[{id:'file-a', filename:'report.md'}]}],
    ['optional input', 'reference', {evidenceRefOptions:[{...ref,ref:'reference'}], optionalAttachments:[{id:'reference',role:'input'}]}],
    ['ambiguous', 'file-a', {evidenceRefOptions:[ref,{...ref,kind:'image'}]}],
    ['non-attachment', 'file-a', {evidenceRefOptions:[{...ref,kind:'text'}]}],
    ['missing fingerprint', 'file-a', {evidenceRefOptions:[{kind:'file',ref:'file-a'}]}],
    ['no choices', 'file-a', {}],
  ]) {
    const f = fixture(t, overrides);
    const turn = await prepare({ identity:{}, taskId:'t', requested:{acceptanceMode:'auto'}, runtime:f.runtime, request:f.request });
    writeEvidenceReport(turn, [value]);
    await assert.rejects(turn.afterTurn('completed'), error => error.code === 'INVALID_ACCEPTANCE_EVIDENCE_REF' &&
      error.checkIndex === 0 && error.refIndex === 0, label);
    assert.ok(f.calls.every(call => !call.body), label+' must fail before submitting a decision');
  }
});

test('malformed evidence references report their exact check before submission and permit corrected retry', async t => {
  const ref = { kind:'file', ref:'file-a', fingerprint:'a'.repeat(64) };
  const criteria = [{id:'c1',label:'First criterion'},{id:'c2',label:'Second criterion'}];
  for (const refs of [null, 'file-a', [null], [{...ref,extra:'ignored?'}], [{...ref,kind:'attachment'}],
    [{...ref,ref:' '}], [{...ref,ref:'a'.repeat(513)}], [{...ref,fingerprint:'a'.repeat(63)}],
    [{...ref,fingerprint:'a'.repeat(64)+'\n'}], [{...ref,kind:'commit',fingerprint:'a'.repeat(40)+'\n'}],
    [{...ref,note:42}], [{...ref,note:'🔎'.repeat(1001)}], [ref,{...ref,ref:' file-a '}], Array(21).fill(ref)]) {
    const f = fixture(t, {criteria,evidenceRefOptions:[ref]});
    const turn = await prepare({ identity:{}, taskId:'t', requested:{acceptanceMode:'auto'}, runtime:f.runtime, request:f.request });
    const report = writeEvidenceReport(turn, [], criteria);
    report.checks[1].evidenceRefs = refs;
    fs.writeFileSync(turn.reportPath, JSON.stringify(report));
    await assert.rejects(turn.afterTurn('completed'), error => error.code === 'INVALID_ACCEPTANCE_EVIDENCE_REF' &&
      error.checkIndex === 1 && /第 2 项/.test(error.message) && !error.message.includes('file-a'));
    assert.ok(f.calls.every(call => !call.body));
    writeEvidenceReport(turn, ['file-a'], criteria);
    await turn.afterTurn('completed');
    assert.equal(f.calls.filter(call => call.body).length, 1);
  }
});

test('evidence-reference limits match the Hub across checks and keep text-only reports compatible', async t => {
  const refs = Array.from({length:20}, (_, i) => ({kind:'file',ref:'file-'+i,fingerprint:'a'.repeat(64)}));
  for (const count of [10, 11]) {
    const criteria = Array.from({length:count}, (_, i) => ({id:'criterion-'+i,label:'Criterion '+i}));
    const f = fixture(t, {criteria,evidenceRefOptions:refs,attachmentIds:refs.map(ref=>ref.ref)});
    const turn = await prepare({ identity:{}, taskId:'t', requested:{acceptanceMode:'auto'}, runtime:f.runtime, request:f.request });
    writeEvidenceReport(turn, refs.map(ref=>ref.ref), criteria);
    if (count === 10) {
      await turn.afterTurn('completed');
      assert.equal(f.calls.find(call => call.body).body.report.checks.flatMap(check=>check.evidenceRefs).length, 200);
    } else {
      await assert.rejects(turn.afterTurn('completed'), error => error.code === 'INVALID_ACCEPTANCE_EVIDENCE_REF' &&
        error.reason === 'too_many_refs' && error.checkIndex === 10);
      assert.ok(f.calls.every(call => !call.body));
    }
  }
  const f = fixture(t), turn = await prepare({ identity:{}, taskId:'t', requested:{acceptanceMode:'auto'}, runtime:f.runtime, request:f.request });
  const report = writeEvidenceReport(turn, []); delete report.checks[0].evidenceRefs;
  fs.writeFileSync(turn.reportPath, JSON.stringify(report));
  await turn.afterTurn('completed');
  assert.deepEqual(f.calls.find(call=>call.body).body.report, report);
});

test('large review context omits complete reference choices without truncating identities or fingerprints', async t => {
  const refs = Array.from({ length: 100 }, (_, i) => ({ kind: 'file', ref: 'file-' + i + '-' + 'x'.repeat(180), fingerprint: 'a'.repeat(64) }));
  const f = fixture(t, { evidenceRefOptions: refs, artifact: { manifest: 'Large manifest '.repeat(4000) } });
  const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
    runtime: f.runtime, request: f.request });
  const section = turn.text.split('可选 evidenceRefs（内部版本引用）：\n')[1].split('\n\n')[0];
  const emitted = section.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  assert.ok(emitted.length > 0 && emitted.length < refs.length);
  for (const ref of emitted) assert.ok(refs.some(source => JSON.stringify(source) === JSON.stringify(ref)));
  assert.ok(turn.text.length <= 50000);
  assert.doesNotMatch(turn.displayText, /fingerprint|file-0/);
});

test('queued automatic review rejects changed reference choices or a Hub that no longer supports them', async t => {
  for (const change of ['changed', 'unsupported']) {
    const f = fixture(t, { evidenceRefOptions: [{ kind: 'file', ref: 'file-a', fingerprint: 'a'.repeat(64) }] });
    const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
      runtime: f.runtime, request: f.request });
    if (change === 'changed') f.context.evidenceRefOptions[0].fingerprint = 'b'.repeat(64);
    else delete f.context.evidenceRefOptions;
    await assert.rejects(turn.beforeTurn(), /验收版本已变化/);
    assert.ok(f.calls.every(call => !call.body));
  }
});

test('queued automatic review accepts equivalent reference choices in a different list or object-field order', async t => {
  const refs = [{ kind: 'file', ref: 'file-a', fingerprint: 'a'.repeat(64) },
    { kind: 'text', ref: 'artifact:v1:text', fingerprint: 'b'.repeat(64) }];
  const f = fixture(t, { evidenceRefOptions: refs });
  const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
    runtime: f.runtime, request: f.request });
  f.context.evidenceRefOptions = refs.toReversed().map(ref => ({ fingerprint: ref.fingerprint, ref: ref.ref, kind: ref.kind }));
  await turn.beforeTurn();
  assert.ok(f.calls.every(call => !call.body));
});

test('停止、失败、缺报告和标准不足都不自动批准', async t => {
  const f = fixture(t);
  const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
    runtime: f.runtime, request: f.request });
  await turn.afterTurn('stopped'); await turn.afterTurn('failed');
  await assert.rejects(turn.afterTurn('completed'), /验收报告/);
  assert.ok(f.calls.every(c => !c.body));
  f.context.criteria = [];
  await assert.rejects(prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
    runtime: f.runtime, request: f.request }), /验收标准/);
});

test('manual-only deliveries reject automatic review before execution, including queued and older Hub contexts', async t => {
  const f = fixture(t, { readiness: { requiresHumanConfirmation: true } });
  const options = { identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' }, runtime: f.runtime, request: f.request };
  await assert.rejects(prepare(options), /手动验收/);
  const analysis = await prepare({ ...options, requested: {} });
  assert.equal(typeof analysis.afterTurn, 'function');
  await analysis.afterTurn('failed');
  assert.equal(f.notices.length, 0);
  f.context.readiness.requiresHumanConfirmation = false;
  const queued = await prepare(options);
  f.context.readiness.requiresHumanConfirmation = true;
  await assert.rejects(queued.beforeTurn(), /手动验收/);
  delete f.context.readiness;
  f.context.artifact = { kind: 'manual', manifest: { manual: true } };
  await assert.rejects(prepare(options), /手动验收/);
  assert.ok(f.calls.every(call => !call.body));
});

test('review bubbles preserve business text while machine identifiers remain in model context', async t => {
  const f = fixture(t, { artifact: { id: 'artifact-secret-id', checksum: 'digest', manifest: { complete: true } },
    attachments: [{ id: 'file-a', filename: '交付物.md' }] });
  const turn = await prepare({ identity: {}, taskId: 't', instruction: '检查文风', requested: { acceptanceMode: 'auto' },
    runtime: f.runtime, request: f.request });
  assert.match(turn.displayText, /作文/); assert.match(turn.displayText, /字数400字/);
  assert.match(turn.displayText, /交付物.md/); assert.match(turn.displayText, /检查文风/);
  assert.doesNotMatch(turn.displayText, /artifact-secret-id|file-a|digest|criterion|checks|验收报告-/);
  assert.match(turn.text, /artifact-secret-id/); assert.match(turn.text, /file-a/);
  assert.match(turn.text, /criterion/); assert.match(turn.text, /验收报告-/);
});

test('排队期间产出更新或审核权收回时拒绝使用旧快照', async t => {
  const f = fixture(t);
  const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
    runtime: f.runtime, request: f.request });
  f.context.artifactVersionId = 'v2';
  await assert.rejects(turn.beforeTurn(), /版本.*变化/);
  assert.ok(f.calls.every(c => !c.body));
});

test('自动验收不会从上轮报告或不完整检查项中推断通过', async t => {
  const f = fixture(t);
  const options = { identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' }, runtime: f.runtime, request: f.request };
  const a = await prepare(options), b = await prepare(options);
  assert.notEqual(a.reportPath, b.reportPath);
  fs.writeFileSync(b.reportPath, JSON.stringify({ verdict: 'approve', summary: '有附件', checks: [] }));
  await assert.rejects(b.afterTurn('completed'), /验收报告/);
  assert.ok(f.calls.every(c => !c.body));
});

test('automatic review binds the report to the current acceptance directory', async t => {
  const f = fixture(t);
  const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
    runtime: f.runtime, request: f.request });
  assert.ok(turn.text.includes(JSON.stringify(turn.reportPath)));
  assert.match(turn.text, /唯一验收报告路径/);
  assert.match(turn.text, /禁止从附件路径.*\.soduwork-inputs.*chat-\*/);
  assert.match(turn.text, /从上述唯一路径读回/);
  assert.match(turn.text, /write 工具写入报告、read 工具读回/);
});

test('only automatic review receives a client-generated report path', async t => {
  const f = fixture(t);
  const supplied = path.join(f.cwd, '验收报告-supplied.json');
  const review = acceptanceMode => prepare({ identity: {}, taskId: 't', runtime: f.runtime, request: f.request,
    requested: { acceptanceMode, reportPath: supplied, acceptanceReportPath: supplied } });
  const automatic = await review('auto');
  assert.equal(path.dirname(automatic.reportPath), f.cwd);
  assert.notEqual(automatic.reportPath, supplied);
  assert.equal((await review('manual')).reportPath, undefined);
});

test('automatic review reports a missing report without scanning another directory', async t => {
  const f = fixture(t);
  const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
    runtime: f.runtime, request: f.request });
  const wrongDirectory = path.join(f.cwd, 'attachment-workspace');
  fs.mkdirSync(wrongDirectory);
  fs.writeFileSync(path.join(wrongDirectory, path.basename(turn.reportPath)), JSON.stringify({
    verdict: 'approve', summary: 'Valid report in the wrong directory',
    checks: [{ criterion: 'c1', result: 'pass', evidence: 'Read the submitted file' }],
  }));
  await assert.rejects(turn.afterTurn('completed'), error =>
    error.code === 'ACCEPTANCE_REPORT_MISSING' && /未写入指定路径/.test(error.message));
  assert.ok(f.calls.every(c => !c.body));
});

test('过程文件默认不进入验收上下文，明确选择后才按附件 ID 读取', async t => {
  const f = fixture(t, {
    attachmentIds: ['file-a'],
    attachments: [{id: 'file-a', filename: '交付物.md'}],
    optionalAttachments: [
      {id: 'process-a', filename: '过程记录.md', role: 'process', size: 120},
      {id: 'verify-a', filename: '核验截图.png', role: 'verification', size: 240},
      {id: 'old-output', filename: '上一轮交付.md', role: 'output', size: 320},
    ],
  });
  const base = await prepare({ identity: {}, taskId: 't', requested: {}, runtime: f.runtime, request: f.request });
  assert.deepEqual(base.attachmentIds, ['file-a']);
  assert.doesNotMatch(base.text, /过程记录\.md/);
  assert.doesNotMatch(base.text, /上一轮交付\.md/);
  const selected = await prepare({ identity: {}, taskId: 't',
    requested: { acceptanceAttachmentIds: ['process-a'] }, runtime: f.runtime, request: f.request });
  assert.deepEqual(selected.attachmentIds, ['file-a', 'process-a']);
  assert.match(selected.text, /过程记录\.md/);
  assert.match(selected.displayText, /交付成果\n- 交付物\.md\n\n过程与验证材料\n- 过程记录\.md/);
  assert.doesNotMatch(selected.displayText, /上一轮交付\.md|核验截图\.png|process-a/);
  await assert.rejects(prepare({ identity: {}, taskId: 't',
    requested: { acceptanceAttachmentIds: ['missing'] }, runtime: f.runtime, request: f.request }), /过程文件已变化/);
});

test('requirement references are mandatory read-only review inputs, separate from optional evidence', async t => {
  const reference = { id: 'reference-a', filename: '原始参考.md', role: 'input', size: 8 };
  const f = fixture(t, { attachments: [{ id: 'file-a', filename: '交付物.md' }],
    optionalAttachments: [reference, { id: 'process-a', filename: '过程.md', role: 'process' },
      { id: 'old-a', filename: '旧交付.md', role: 'output' }] });
  for (const acceptanceMode of ['manual', 'auto']) {
    const turn = await prepare({ identity: {}, taskId: 't',
      requested: { acceptanceMode, acceptanceAttachmentIds: ['reference-a'] },
      runtime: f.runtime, request: f.request });
    assert.deepEqual(turn.attachmentIds, ['file-a', 'reference-a']);
    assert.deepEqual(turn.referenceAttachmentIds, ['reference-a']);
    assert.deepEqual(turn.optionalAttachmentIds, []);
    assert.match(turn.text, /原始参考\.md.*只读参考，不是交付物/);
    assert.match(turn.displayText, /交付成果\n- 交付物\.md\n\n需求附件\n- 原始参考\.md/);
    assert.doesNotMatch(turn.displayText, /reference-a|过程\.md|旧交付\.md/);
    await turn.beforeTurn();
    reference.id = 'reference-replaced';
    await assert.rejects(turn.beforeTurn(), /验收版本已变化/);
    reference.id = 'reference-a';
  }
  assert.ok(f.calls.every(call => !call.body), 'preparation must never decide or execute the requirement');
});

test('自动验收退回时输出返修卡并显示实际返修去向', async t => {
  const f = fixture(t);
  const originalRequest = f.request;
  f.request = async (identity, route, body) => {
    const result = await originalRequest(identity, route, body);
    return body ? { ...result, rework: { started: true } } : result;
  };
  const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
    runtime: f.runtime, request: f.request });
  fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'reject', summary: '字数不足',
    checks: [{ criterion: 'c1', result: 'fail', evidence: '正文只有 280 字' }] }));
  await turn.afterTurn('completed');
  assert.match(f.notices[0][1], /验收退回卡/);
  assert.match(f.notices[0][1], /原 AI 已继续修改/);
});

test('rejected delivery reports executor confirmation without claiming a missing session or automatic rework', async t => {
  const f = fixture(t);
  const request = async (identity, route, body) => {
    const result = await f.request(identity, route, body);
    return body ? { ...result, rework: { started: false, waitingForExecutor: true } } : result;
  };
  const turn = await prepare({ identity: {}, taskId: 't', requested: { acceptanceMode: 'auto' },
    runtime: f.runtime, request });
  fs.writeFileSync(turn.reportPath, JSON.stringify({ verdict: 'reject', summary: '字数不足',
    checks: [{ criterion: 'c1', result: 'fail', evidence: '正文只有 280 字' }] }));
  await turn.afterTurn('completed');
  await turn.afterTurn('completed');
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0][1], /等待执行人根据返修意见继续修正/);
  assert.doesNotMatch(f.notices[0][1], /未找到可续跑会话|原 AI 已继续修改/);
  assert.equal(f.calls.filter(call => call.body).length, 1);
});

test('同人复用原执行会话只允许绑定的执行设备和需求进入验收轮次', async t => {
  const f = fixture(t, { task: {
    id: 't', title: '作文', note: '写一篇400字作文', ownerClientId: 'client-1',
    workRouting: { conversationTurn: { conversationId: 'chat' } },
  }});
  f.runtime.handle.taskIds = ['t'];
  const turn = await prepare({ identity: { clientId: 'client-1' }, taskId: 't',
    requested: { acceptanceExecutionSession: true }, runtime: f.runtime, request: f.request });
  assert.equal(turn.acceptanceOnly, true);
  await assert.rejects(prepare({ identity: { clientId: 'other-client' }, taskId: 't',
    requested: { acceptanceExecutionSession: true }, runtime: f.runtime, request: f.request }), /执行设备/);
  await assert.rejects(prepare({ identity: { clientId: 'client-1' }, taskId: 't',
    requested: { acceptanceExecutionSession: true }, runtime: { ...f.runtime,
      handle: { ...f.runtime.handle, sessionId: 'another-chat' } }, request: f.request }), /原执行会话/);
  await assert.rejects(prepare({ identity: { clientId: 'client-1' }, taskId: 't',
    requested: { acceptanceExecutionSession: true }, runtime: { ...f.runtime,
      handle: { ...f.runtime.handle, taskIds: ['other-task'] } }, request: f.request }), /尚未绑定/);
});

test('验收上下文失去当前验收权限时不能借用普通执行会话', async t => {
  const f = fixture(t, { canDecide: false, task: {
    id: 't', ownerClientId: 'client-1', workRouting: { conversationTurn: { conversationId: 'chat' } },
  }});
  f.runtime.handle.taskIds = ['t'];
  await assert.rejects(prepare({ identity: { clientId: 'client-1' }, taskId: 't',
    requested: { acceptanceExecutionSession: true }, runtime: f.runtime, request: f.request }), /指定验收人/);
});

test('同执行人与验收人复用原执行会话时，验收轮次必须绑定会话、设备和需求', async t => {
  const f = fixture(t, {
    task: {
      id: 't', title: '作文', note: '写一篇400字作文', ownerClientId: 'device-1',
      workRouting: { conversationTurn: { conversationId: 'chat' } },
    },
  });
  f.runtime.handle.taskRef = 't';
  const turn = await prepare({
    identity: { clientId: 'device-1' }, taskId: 't',
    requested: { acceptanceExecutionSession: true }, runtime: f.runtime, request: f.request,
  });
  assert.match(turn.text, /验收分析/);
  await turn.beforeTurn();
  assert.equal(f.calls.length, 2);
});

test('复用原执行会话时拒绝会话、设备或需求绑定不一致', async t => {
  const cases = [
    {
      label: '会话',
      runtime: { sessionId: 'other', taskRef: 't' },
      identity: { clientId: 'device-1' },
      expected: /原执行会话已不存在/,
    },
    {
      label: '设备',
      runtime: { sessionId: 'chat', taskRef: 't' },
      identity: { clientId: 'device-2' },
      expected: /原执行会话不属于当前执行设备/,
    },
    {
      label: '需求',
      runtime: { sessionId: 'chat', taskRef: 'other-task' },
      identity: { clientId: 'device-1' },
      expected: /原执行会话尚未绑定这项需求/,
    },
  ];
  for (const item of cases) {
    const f = fixture(t, {
      task: {
        id: 't', title: '作文', note: '写一篇400字作文', ownerClientId: 'device-1',
        workRouting: { conversationTurn: { conversationId: 'chat' } },
      },
    });
    Object.assign(f.runtime.handle, item.runtime);
    await assert.rejects(prepare({
      identity: item.identity, taskId: 't', requested: { acceptanceExecutionSession: true },
      runtime: f.runtime, request: f.request,
    }), item.expected, item.label);
  }
});

test('验收准备与排队前复核都要求 Hub 明确授予当前账号决策权', async t => {
  const f = fixture(t, { canDecide: false });
  await assert.rejects(prepare({ identity: {}, taskId: 't', requested: {},
    runtime: f.runtime, request: f.request }), /当前账号不是本次指定验收人/);

  const linked = fixture(t, {
    canDecide: true,
    task: { id: 't', title: '作文', ownerClientId: 'device-1',
      workRouting: { conversationTurn: { conversationId: 'chat' } } },
  });
  linked.runtime.handle.taskRef = 't';
  const turn = await prepare({ identity: { clientId: 'device-1' }, taskId: 't',
    requested: { acceptanceExecutionSession: true }, runtime: linked.runtime, request: linked.request });
  linked.context.canDecide = false;
  await assert.rejects(turn.beforeTurn(), /本次验收权限已变化/);

  const missingTask = fixture(t, {
    task: { id: 't', title: '作文', ownerClientId: 'device-1',
      workRouting: { conversationTurn: { conversationId: 'chat' } } },
  });
  missingTask.runtime.handle.taskRef = 't';
  let initialContext = true;
  const linkedTurn = await prepare({ identity: { clientId: 'device-1' }, taskId: 't',
    requested: { acceptanceExecutionSession: true }, runtime: missingTask.runtime,
    request: async (identity, route, body) => {
      if (body) return missingTask.request(identity, route, body);
      const result = { ...missingTask.context };
      if (!initialContext) result.task = undefined;
      initialContext = false;
      return result;
    } });
  await assert.rejects(linkedTurn.beforeTurn(), /原执行会话已不存在/);
});
test('oversized acceptance context is compacted without losing review metadata', async t => {
  const f = fixture(t, {
    task: { id: 't', title: 'Large task', note: 'note-' + 'x'.repeat(70000) },
    artifact: { version: 'v1', gallery: 'g'.repeat(70000) },
    evidence: [{ id: 'evidence-1', detail: 'e'.repeat(70000) }],
    optionalAttachments: [{ id: 'optional-proof', filename: 'verification.txt', size: 42 }],
    criteria: [
      { id: 'criterion-one', label: 'criterion-one-' + 'c'.repeat(70000) },
      { id: 'criterion-two', label: 'criterion-two' },
    ],
  });
  const turn = await prepare({ identity: {}, taskId: 't',
    requested: { acceptanceMode: 'auto', acceptanceAttachmentIds: ['optional-proof'] }, runtime: f.runtime, request: f.request });
  assert.ok(turn.text.length < 50000);
  assert.match(turn.text, /需求：Large task/);
  assert.match(turn.text, /本次固定交付版本：v1/);
  assert.match(turn.text, /optional-proof/);
  assert.equal(turn.text.split('已有证据：').length, 2);
  assert.match(turn.text, /criterion-one/);
  assert.match(turn.text, /criterion-two/);
  assert.match(turn.text, /Some content omitted/);
  assert.ok(turn.displayText.length < 16000);
  assert.doesNotMatch(turn.displayText, /Some content omitted|Read the bound attachments|optional-proof/);
  assert.ok(turn.reportPath);
  await turn.beforeTurn();
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(c => !c.body));
});
