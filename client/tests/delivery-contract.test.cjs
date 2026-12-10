'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const delivery = require('../main/conversation/delivery-contract.js');
const harness = require('../main/conversation/goal-harness.js');

function file(root, relative, size, at) {
  return {
    path: path.join(root, relative),
    relative: relative.replace(/\\/g, '/'),
    name: path.basename(relative),
    size: size || 10,
    at: at || 1,
  };
}

test('fallback delivery keeps final documents and one website entry, not project internals', () => {
  const root = path.join(os.tmpdir(), 'soduwork-delivery-contract');
  const files = [
    file(root, 'src/app.js', 20, 4),
    file(root, 'site/styles.css', 20, 4),
    file(root, 'site/about.html', 20, 3),
    file(root, 'site/index.html', 20, 2),
    file(root, 'package.json', 20, 5),
    file(root, 'code-review.json', 20, 6),
    file(root, 'test-screenshot.png', 20, 7),
    file(root, '04-command-output.png', 20, 7),
    file(root, 'final-report.docx', 20, 8),
    file(root, 'launch-demo.mp4', 20, 9),
  ];
  const result = delivery.infer(files);
  assert.deepEqual(result.items.map((item) => item.kind).sort(), ['document', 'video', 'website']);
  assert.equal(result.items.find((item) => item.kind === 'website').relative, 'site/index.html');
  assert.match(result.items.find((item) => item.kind === 'website').artifactId, /^art_[a-f0-9]{24}$/);
  assert.deepEqual(result.items.find((item) => item.kind === 'website').actions,
    ['preview', 'open', 'reveal']);
  assert.deepEqual(result.items.find((item) => item.kind === 'video').actions,
    ['preview', 'open', 'reveal']);
  assert.equal(result.items.some((item) => item.name === 'package.json'), false);
  assert.equal(result.items.some((item) => item.name === '04-command-output.png'), false);
});

test('a website changed in the active turn wins over a stale built website', () => {
  const root = path.join(os.tmpdir(), 'soduwork-delivery-current-turn');
  const stale = { ...file(root, 'old-site/dist/index.html', 20, 20), changedInTurn: false };
  const current = { ...file(root, 'new-site/index.html', 20, 10), changedInTurn: true };
  const result = delivery.infer([stale, current]);
  assert.equal(result.items.find((item) => item.kind === 'website').relative,
    'new-site/index.html');
});

test('fallback recognizes Chinese result names and excludes process evidence', () => {
  const root = path.join(os.tmpdir(), 'soduwork-delivery-chinese');
  const result = delivery.infer([
    file(root, '\u6700\u7ec8\u4ea7\u54c1\u65b9\u6848.md', 20, 9),
    file(root, '\u4ea7\u54c1\u65b9\u6848\u8349\u7a3f.md', 20, 8),
    file(root, '\u9a8c\u6536\u6d4b\u8bd5\u622a\u56fe.png', 20, 7),
  ]);
  assert.deepEqual(result.items.map((item) => item.name),
    ['\u6700\u7ec8\u4ea7\u54c1\u65b9\u6848.md']);
});

test('a test plan is a deliverable in English as well as Chinese', () => {
  const root = path.join(os.tmpdir(), 'soduwork-test-plan');
  const rows = ['SoduWork-test-plan.md', 'SoduWork_test_plan_v1.md', '测试方案.md', 'test-plan-debug.md', 'test-plan-screenshot.pdf',
    'tests/test-plan.md'].map(name => file(root, name));
  assert.deepEqual(delivery.infer(rows).items.map(item => item.relative), ['SoduWork-test-plan.md', 'SoduWork_test_plan_v1.md', '测试方案.md']);
});

test('explicit manifest is authoritative and rejects workspace escapes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-manifest-'));
  try {
    fs.mkdirSync(path.join(root, '.soduwork'), { recursive: true });
    fs.writeFileSync(path.join(root, 'deck.pptx'), 'ppt');
    fs.writeFileSync(path.join(root, '.soduwork', 'delivery.json'), JSON.stringify({
      schemaVersion: 1,
      summary: 'Ready',
      deliverables: [
        { path: 'deck.pptx', kind: 'presentation', title: 'Quarterly deck' },
        { path: '../secret.txt', kind: 'file', title: 'No' },
      ],
    }));
    const result = delivery.classify(root, [file(root, 'deck.pptx', 3, 2)]);
    assert.equal(result.source, 'manifest');
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].title, 'Quarterly deck');
    assert.equal(result.warnings.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('generic manifest kind keeps the real known document format', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-manifest-kind-'));
  try {
    fs.mkdirSync(path.join(root, '.soduwork'), { recursive: true });
    fs.writeFileSync(path.join(root, 'proof.md'), 'SODUWORK_FINAL_GATE_OK');
    fs.writeFileSync(path.join(root, '.soduwork', 'delivery.json'), JSON.stringify({
      schemaVersion: 1,
      deliverables: [{ path: 'proof.md', kind: 'file', title: 'proof.md' }],
    }));
    const result = delivery.classify(root, [file(root, 'proof.md', 18, 2)]);
    assert.equal(result.items[0].kind, 'document');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('goal harness persists phase progress and acceptance criteria', () => {
  const initial = harness.compile({
    goal: 'Build a complete website',
    acceptance: 'Loads; keyboard works',
  });
  assert.equal(initial.workKind, 'website');
  assert.deepEqual(initial.criteria, ['Loads', 'keyboard works']);
  const verified = harness.advance(initial, 'verify', 'running', 'checking');
  assert.deepEqual(verified.phases.map((item) => item.state),
    ['completed', 'completed', 'completed', 'running', 'pending']);
  const restored = harness.fromEntries([
    { type: 'custom', customType: harness.ENTRY_TYPE, data: verified },
  ]);
  assert.equal(restored.phase, 'verify');
});

test('engineering work defaults to a summary while explicit standalone results remain available', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-code-result-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    const files = ['index.html', 'README.md', 'docs/changes.md', 'src/app.js'].map(name => file(root, name));
    assert.deepEqual(delivery.classify(root, files).items, []);
    fs.mkdirSync(path.join(root, '.soduwork'));
    fs.writeFileSync(path.join(root, 'report.md'), '# Analysis');
    fs.writeFileSync(path.join(root, '.soduwork/delivery.json'), JSON.stringify({schemaVersion: 1, deliverables: [{path:'report.md'}]}));
    assert.equal(delivery.classify(root, [...files, file(root,'report.md')]).items[0].name, 'report.md');
    fs.writeFileSync(path.join(root, '.soduwork/delivery.json'), JSON.stringify({schemaVersion:1,presentation:'summary',summary:'Fixed and verified',deliverables:[]}));
    const summary = delivery.classify(root, [...files, file(root,'report.md')]);
    assert.equal(summary.presentation, 'summary');
    assert.equal(summary.summary, 'Fixed and verified');
    assert.deepEqual(summary.items, []);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('single standalone HTML and ordinary documents do not require a manifest', () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'soduwork-final-file-'));
  try {
    const result=delivery.classify(root,[file(root,'demo.html'),file(root,'proposal.md')]);
    assert.deepEqual(result.items.map(f=>f.kind).sort(),['document','website']);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('website images require delivery intent; standalone image results remain deliverables',()=>{
  const root=path.join(os.tmpdir(),'delivery-images');
  const page=file(root,'index.html'),image=file(root,'final-hero.png');
  assert.deepEqual(delivery.infer([page,image]).items.map(row=>row.name),['index.html']);
  assert.deepEqual(delivery.infer([image]).items.map(row=>row.name),['final-hero.png']);
});

test('JSON results are inferred only with delivery intent and retain turn provenance', () => {
  const root = path.join(os.tmpdir(), 'soduwork-json-results');
  const files = ['spring-parallel-prose.json', 'final-result.json', 'outputs/customers.json', 'deliverables/catalog.JSON',
    'exports/records.json', 'data/customers.json'].map(name => ({ ...file(root, name), changedInTurn: true }));
  files.push({ ...file(root, 'outputs/previous.json'), changedInTurn: false });
  const result = delivery.infer(files);
  assert.deepEqual(result.items.map(item => item.relative), [
    'spring-parallel-prose.json', 'final-result.json', 'outputs/customers.json', 'deliverables/catalog.JSON',
    'exports/records.json', 'outputs/previous.json',
  ]);
  assert.ok(result.items.every(item => item.kind === 'file' && item.primary));
  assert.equal(result.items[0].changedInTurn, true);
  assert.equal(result.items.at(-1).changedInTurn, false);
});

test('JSON output inference excludes configuration, locks and process evidence', () => {
  const root = path.join(os.tmpdir(), 'soduwork-json-process');
  const names = ['outputs/package.json', 'outputs/package-lock.json', 'outputs/npm-shrinkwrap.json',
    'outputs/tsconfig.build.json', 'outputs/app.config.json', 'outputs/config.json',
    'outputs/settings.json', 'outputs/.eslintrc.json', 'outputs/results.lock.json',
    'outputs/logs/results.json', 'outputs/cache/results.json', 'outputs/.cache/results.json',
    'outputs/config/results.json', 'outputs/src/results.json', 'outputs/test-results.json',
    'outputs/code-review.json', 'outputs/workflow-decision.json', 'outputs/debug-result.json',
    'credentials.json', 'secrets.json', 'auth.json', 'token.json', 'service-account.json',
    '.private/result.json', 'outputs/.hidden/result.json'];
  assert.deepEqual(delivery.infer(names.map(name => file(root, name))).items, []);
});

test('repository JSON is inferred only from output directories while manifests remain authoritative', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-json-project-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    const files = ['result.json', 'data/result.json', 'outputs/records.json'].map(name => file(root, name));
    assert.deepEqual(delivery.classify(root, files).items.map(item => item.relative), ['outputs/records.json']);
    fs.mkdirSync(path.join(root, '.soduwork'));
    fs.writeFileSync(path.join(root, '.soduwork/delivery.json'), JSON.stringify({
      schemaVersion: 1, deliverables: [{ path: 'package.json', kind: 'file' }],
    }));
    assert.deepEqual(delivery.classify(root, files).items.map(item => item.relative), ['package.json']);
    fs.writeFileSync(path.join(root, '.soduwork/delivery.json'), JSON.stringify({
      schemaVersion: 1, presentation: 'summary', deliverables: [],
    }));
    assert.deepEqual(delivery.classify(root, files).items, []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a completed reply registers its observed files without writing into the project', t => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-chat-delivery-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const target = path.join(cwd, 'final report.pdf');
  fs.writeFileSync(target, 'synthetic');
  const observed = require('../main/pi-session/outputs').scan(cwd, 0, Date.now() - 5000);
  const speech = (text, extra) => ({ messages: [{ role: 'user', text: 'Generate a report' }, { role: 'assistant', text, ...extra }] });
  const link = '[Report](final%20report.pdf)';
  const receipt = delivery.fromReply(cwd, speech(link), observed);
  assert.equal(receipt.delivery.source, 'conversation');
  assert.deepEqual(receipt.delivery.items.map(item => item.path), [target]);
  assert.deepEqual(receipt.delivery.warnings, []);
  assert.deepEqual(fs.readdirSync(cwd), ['final report.pdf']);
  assert.equal(delivery.fromReply(cwd, speech(link, { done: false }), observed), observed);
  assert.equal(delivery.fromReply(cwd, speech('`' + link + '`'), observed), observed);
  assert.equal(delivery.fromReply(cwd, speech(link + ' [Missing](other.pdf)'), observed).delivery.warnings.length, 1);
  fs.writeFileSync(target, 'replacement bytes');
  assert.equal(delivery.fromReply(cwd, speech(link), observed), observed);
});

test('Markdown URI destinations distinguish spaces from literal percent sequences', t => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-delivery-uri-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const cases = [['report%20final.pdf', 'report final.pdf'], ['report%2520final.pdf', 'report%20final.pdf'],
    ['report%zz.pdf', 'report%zz.pdf']];
  for (const [, name] of cases) fs.writeFileSync(path.join(cwd, name), name);
  const observed = require('../main/pi-session/outputs').scan(cwd, 0, Date.now() - 5000);
  for (const [href, name] of cases) {
    const messages = [{ role: 'user', text: 'Generate a report' }, { role: 'assistant', text: `[Download](${href})` }];
    const receipt = delivery.fromReply(cwd, { messages }, observed);
    assert.deepEqual(receipt.delivery.items.map(file => file.relative), [name], href);
    assert.deepEqual(receipt.delivery.warnings, []);
  }
  for (const href of ['missing%zz.pdf', 'private/%2e%2e/report%20final.pdf']) {
    assert.equal(delivery.replyReferences(cwd, `[Download](${href})`, observed.files).linked.size, 0);
  }
});

test('a new reply can deliver a different file after upgrading a simple legacy manifest', t => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-legacy-delivery-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, delivery.MANIFEST_RELATIVE);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(path.join(cwd, 'previous.txt'), 'previous');
  const manifest = { schemaVersion: 1, deliverables: [{ path: 'previous.txt' }] };
  const start = Date.now() - 5000;
  fs.writeFileSync(file, JSON.stringify(manifest));
  fs.utimesSync(file, 42, 42);
  fs.writeFileSync(path.join(cwd, 'new.txt'), 'new');
  const state = { messages: [{ role: 'user', text: 'Make a new report' }, { role: 'assistant', text: '[Report](new.txt)' }] };
  const collect = () => delivery.fromReply(cwd, state, require('../main/pi-session/outputs').scan(cwd, 0, start));
  assert.deepEqual(collect().delivery.items.map(item => item.relative), ['new.txt']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), manifest);
  fs.writeFileSync(file, JSON.stringify({ ...manifest, presentation: 'summary' }));
  fs.utimesSync(file, 42, 42);
  assert.equal(collect().delivery.presentation, 'summary');
});

test('a filename cannot nominate a different turn, workspace, or replaced byte revision', async t => {
  const journal = require('../main/conversation/file-change-journal');
  const outputs = require('../main/pi-session/outputs');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'named-output-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const target = path.join(cwd, '图示.png'), changedAt = new Date(Date.now() - 1000);
  const before = await journal.snapshot(cwd);
  fs.writeFileSync(target, 'revision A');
  fs.utimesSync(target, changedAt, changedAt);
  const original = journal.compare(before, await journal.snapshot(cwd), { turnId: 'original' });
  const scan = outputs.scan(cwd, 0, changedAt.getTime() - 1000);
  const state = (id, text = '文件：图示.png。') => ({ messages: [
    { role: 'user', text: 'Draw an image', submissionId: id },
    { role: 'assistant', text, done: true },
  ] });
  const recover = (id, proof, text) => delivery.fromReply(cwd, state(id, text), { ...scan, fileChanges: proof });
  assert.equal(recover('original', original).delivery.source, 'conversation');
  for (const [id, proof, text] of [
    ['another', original], ['original', { ...original, cwd: path.dirname(cwd) }], ['original', null],
    ['original', { ...original, truncated: true }], ['original', original, 'No file here.'],
    ['original', original, '[`图示.png`](https://example.com/image.png)'],
    ['original', original, '> [Output](图示.png)'], ['original', original, '~~[Output](图示.png)~~'],
    ['original', original, '```md\n[Output](图示.png)\n```'], ['original', { ...original, userMessageIndex: 5 }],
    ['original', original, '`../wrong/图示.png`'], ['original', original, 'file:///unrelated/图示.png'],
  ]) assert.equal(recover(id, proof, text).delivery.source, 'inferred');
  fs.writeFileSync(target, 'revision B');
  fs.utimesSync(target, changedAt, changedAt);
  assert.equal(recover('original', original).delivery.source, 'inferred');
});
