'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const code = fs.readFileSync(path.join(__dirname, '../components/panels/chat-deliveries.js'), 'utf8');

function helper(document, extra = {}) {
  const global = { addEventListener() {}, document, ChatNamedDeliverables: require('../core/named-deliverables'), ...extra };
  vm.runInNewContext(code, { window: global, globalThis: global, URL, document });
  return global.ChatDeliveries;
}

test('report revisions use owner order and keep receipts, failures and independent results separate', () => {
  const api = helper({});
  const revision = n => ({ artifactId: 'version:' + n, originalArtifactId: 'report', kind: 'website',
    relative: 'report.html', title: 'Same', userMessageIndex: n, versionId: String(n), turnId: 'turn-' + n,
    primary: true, at: 100 - n });
  const first = revision(0), second = revision(2), third = revision(4);
  const other = { ...revision(3), originalArtifactId: 'another', relative: 'other/report.html' };
  const failed = { ...revision(6), failedTurn: true };
  const note = { ...revision(7), workingNote: true };
  const data = [second, first, failed, third, other, note];
  const groups = api.fileSections(data);
  assert.deepEqual([...groups.current], [third, other]);
  assert.deepEqual([...groups.previous], [second, first]);
  assert.deepEqual([...groups.other], [failed, note]);
  assert.equal(first.primary, true);
  const live = { kind: 'website', artifactId: 'report', relative: 'report.html', primary: true, at: third.at };
  const duplicate = { ...live, duplicateOfVersion: third.versionId };
  assert.deepEqual([...api.fileSections([live, third]).other], [live]);
  assert.deepEqual([...api.fileSections([duplicate, third]).other], []);
  assert.deepEqual([...api.fileSections([duplicate]).current], [duplicate]);
  const issued = { ...second, requirementTurn: true };
  assert.deepEqual([...api.fileSections([first, issued, third]).current], [issued, third]);
  const receipt = { taskId: 'requirement', publishedTurnId: second.turnId };
  assert.deepEqual([...api.fileSections([first, second, third, receipt]).previous], [first]);
  for (const context of [{ taskId: 'task' }, { acceptanceReview: {} }, { cloudHandoff: { taskId: 'cloud' } }])
    assert.equal(api.fileSections(data, context).previous.length, 0);
  for (const extra of [{ requirementTurn: true }, { taskId: 'issued' }, { pluginDraft: true },
    { kind: 'image' }, { userMessageIndex: undefined }, { handoffFiles: ['bundle'] }])
    assert.equal(api.fileSections([{ ...first, ...extra }, second]).previous.length, 0);
});

test('a partial history page shows only the current report, with its frozen action', () => {
  const nodes = [];
  const child = () => ({ dataset: {}, classList: { toggle() {} }, setAttribute() {},
    appendChild() {}, replaceWith() {}, replaceChildren() {}, querySelector: child });
  const document = { createTextNode: textContent => ({ textContent }), createElement: child };
  const root = { ownerDocument: document, querySelectorAll: () => [], appendChild: node => nodes.push(node) };
  const versions = [0, 2, 4].map(n => ({ artifactId: 'version:' + n, originalArtifactId: 'report', kind: 'website',
    relative: 'report.html', userMessageIndex: n, versionId: String(n), turnId: 'turn-' + n, primary: true }));
  helper(document).decorate(root, versions, 'history', { localReplica: true, status: 'idle',
    history: { truncated: true, messageStart: 6 }, messages: [{ role: 'user' }, { role: 'assistant' }] });
  assert.equal(nodes.length, 1);
  assert.match(nodes[0].innerHTML, /data-open-app="version:4"/);
});

test('cloud card does not paint a package receipt as a saved PC library item', async () => {
  const child = () => ({ textContent: '', hidden: false, dataset: {}, classList: { toggle() {} },
    setAttribute() {}, appendChild() {}, replaceWith() {}, replaceChildren() {}, querySelector: child });
  const retry = child(), card = { ...child(), dataset: {},
    querySelector: selector => selector === '[data-delivery-retry]' ? retry : child() };
  const document = { createElement: tag => tag === 'section' ? card : child(),
    createTextNode: text => ({ textContent: text }), querySelectorAll: () => [card] };
  const message = { dataset: {}, querySelector: () => null, querySelectorAll: () => [], appendChild() {} };
  let decorated = false, saves = 0;
  const root = { ownerDocument: document, querySelectorAll: selector => selector === '[data-delivery]'
    ? decorated ? [card] : [] : [message] };
  const api = {
    getTaskDelivery: async () => { throw Error('Package receipt is not a save receipt'); },
    syncTaskDelivery: async () => { throw Error('Package preparation is not a library save'); },
    getTaskLibraryDeliveryStatus: async (taskId, selected) => {
      assert.equal(taskId, 'cloud');
      assert.deepEqual({...selected}, {round: 1, executionRef: 'run'});
      return { ok: true, delivery: null, manifest: {id: 'immutable', revision: 'v1', files: [{ path: 'a.txt' }] } };
    },
    saveTaskLibraryDelivery: async (_taskId, selected) => {
      assert.deepEqual({...selected}, {round: 1, executionRef: 'run', deliveryId: 'immutable', revision: 'v1'});
      saves++; return { ok: true, delivery: { id: 'local-saved', files: [{ path: 'a.txt' }] } };
    },
  };
  const deliveries = helper(document, { SoduWorkAPI: api });
  const snapshot = { status: 'idle', cloudHandoff: { taskId: 'cloud' } };
  deliveries.decorate(root, [{ taskId: 'cloud', artifactId: 'a', name: 'a.txt', role: 'output', round: 1, sourceRef: 'run' }], 'ref', snapshot);
  decorated = true;
  deliveries.hydrate(root, { ref: 'ref', snapshot });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(retry.title, '保存到资料库');
  assert.equal(saves, 0);
  await deliveries.handle({ closest: selector => selector === '[data-delivery]' ? card
    : selector === '[data-delivery-retry]' ? retry : null }, {});
  assert.equal(saves, 1);
  assert.equal(retry.title, '已保存到资料库，点击查看');
});

test('cloud delivery keeps same-named files from different paths', () => {
  const deliveries = helper();
  const files = [
    { taskId: 'task-1', attachmentId: 'a', artifactId: 'task-output:a', relative: 'docs/README.md', name: 'README.md', role: 'output', round: 1 },
    { taskId: 'task-1', attachmentId: 'b', artifactId: 'task-output:b', relative: 'examples/README.md', name: 'README.md', role: 'output', round: 1 },
  ];
  const rows = deliveries._groupFiles(files, 'task-1');
  assert.equal(rows.length, 2);
  assert.deepEqual(Array.from(rows, row => String(row.relative)), ['docs/README.md', 'examples/README.md']);
});

test('skill archives remain downloadable while legacy installation wrappers stay out of deliveries', () => {
  const deliveries = helper();
  const files = [
    { artifactId: 'skill', name: 'created-skill.skill', pluginDraft: true, skillPackage: true },
    { artifactId: 'legacy-draft', name: 'soduwork-plugin-draft.json', pluginDraft: true, skillPackage: true },
    { artifactId: 'legacy-archive', name: 'created-skill.soduwork-plugin', pluginDraft: true, skillPackage: true },
    { artifactId: 'plugin', name: 'soduwork-plugin-draft.json', pluginDraft: true },
  ];
  assert.deepEqual(Array.from(deliveries._groupFiles(files, ''), file => file.artifactId), ['skill']);
});

test('a nested Skill Studio export represents its loose source files in live and restored chats', t => {
  const base = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'soduwork-skill-delivery-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const skill = 'web-optimizer', source = path.join(base, skill), out = path.join(base, 'outputs', 'skill-v1');
  const members = ['SKILL.md', 'assets/report-template.md', 'references/performance-checklist.md', 'references/notes.md'];
  for (const member of members) {
    fs.mkdirSync(path.dirname(path.join(source, member)), { recursive: true });
    fs.writeFileSync(path.join(source, member), member === 'SKILL.md'
      ? '---\nname: web-optimizer\ndescription: Review website performance and prepare a report.\n---\n# Website review\n' : '# Example\n');
  }
  fs.mkdirSync(path.dirname(out));
  const result = require('../../skills/skill-studio/scripts/skill-package.cjs').build({ source, out, targets: 'soduwork' });
  const archive = path.join(out, result.exports[0].file);
  const draft = require('../main/pi-session/plugin-draft-candidates').describe(base, { path: archive, artifactId: 'skill' });
  assert.equal(draft.pluginKey, skill);
  const child = () => ({ dataset: {}, classList: { toggle() {} }, setAttribute() {}, removeAttribute() {},
    parentElement: { removeAttribute() {}, setAttribute() {} }, append() {}, appendChild() {}, replaceWith() {},
    replaceChildren() {}, querySelector: child });
  const document = { createTextNode: textContent => ({ textContent }), createElement: child };
  const deliveries = helper(document);
  for (const localReplica of [false, true]) {
    const cards = [], reply = { ownerDocument: document, dataset: { chatNode: 'message:1', deliveryTurn: 'create',
      deliveryCurrent: 'true', deliveryFinal: 'true', installOnly: 'true' },
      querySelector: () => null, querySelectorAll: () => [], appendChild: node => cards.push(node) };
    const install = { dataset: { chatNode: 'plugin-draft:skill' }, closest: () => reply };
    const root = { ownerDocument: document, appendChild: reply.appendChild, querySelectorAll(selector) {
      if (selector === '.nplugin-draft[data-chat-node]') return [install];
      return selector === '.nmsg.ai' || selector === '.nmsg.ai,[data-task-stream]' ? [reply] : [];
    } };
    const snapshot = { status: 'idle', localReplica, messages: [{ role: 'user', submissionId: 'create', sentAt: draft.at - 100 },
      { role: 'assistant', done: true, completedAt: draft.at + 100 }] };
    const file = relative => ({ relative, name: path.basename(relative), artifactId: relative,
      at: draft.at, primary: true, changedInTurn: true, kind: 'markdown', size: 120,
      ...(localReplica ? { turnId: 'create', versionId: relative, userMessageIndex: 0 } : {}) });
    const files = [draft, ...members.map(name => file(skill + '/' + name))];
    deliveries.decorate(root, files, 'chat', snapshot);
    assert.equal(cards.length, 0, 'Skill source files should not generate a redundant delivery ZIP');
    // Neither a second report in the same folder nor unrelated files with matching basenames belong to the skill.
    for (const extra of [file(skill + '/report.md'), file('docs/SKILL.md')]) {
      deliveries.decorate(root, [...files, extra], 'chat', snapshot);
      assert.equal(cards.length, 1);
      assert.ok(cards.pop().innerHTML.includes(extra.artifactId));
    }
  }
});

test('settled local and cloud outputs render a delivery card without the unused continuation arrow', () => {
  for (const remote of [false, true]) {
    const child = () => ({ textContent: '', hidden: false, dataset: {}, classList: { toggle() {} },
      setAttribute() {}, appendChild() {}, replaceWith() {}, replaceChildren() {}, querySelector: child });
    const details = child(), appended = [];
    const card = { ...child(), querySelector: selector => selector === '.ndelivery-files' ? details : child() };
    const document = { createElement: tag => tag === 'section' ? card : child(), createTextNode: text => ({ textContent: text }) };
    const message = { dataset: { deliveryCurrent: 'true' }, ownerDocument: document,
      querySelector: () => null, querySelectorAll: () => [], appendChild: value => appended.push(value) };
    const root = { ownerDocument: document, querySelectorAll: selector => selector === '[data-delivery]' ? [] : [message] };
    const taskId = remote ? 'cloud-task' : '';
    const file = { artifactId: 'fixture-result', name: 'index.html', title: 'Current result',
      primary: true, changedInTurn: true, kind: 'website', size: 128, role: 'output', taskId };
    const deliveries = helper(document);
    deliveries.decorate(root, [file], 'fixture-conversation', { status: 'idle',
      ...(remote ? { cloudHandoff: { taskId } } : {}) });
    assert.deepEqual(appended, [card]);
    assert.equal(card.className, 'ndelivery');
    assert.match(card.innerHTML, /data-delivery-retry/);
    assert.match(card.innerHTML, /保存到资料库/);
    assert.equal(details.hidden, true);
    assert.ok(!card.innerHTML.includes('data-delivery-continue'));
    assert.ok(!card.innerHTML.includes('M5 12h13m-5-5 5 5-5 5'));
    assert.ok(!card.innerHTML.includes(remote ? '在云端继续' : '继续会话'));
  }
});

test('cloud website preview rewrites runner loopback to the selected host', () => {
  const deliveries = helper();
  const snapshot = { cloudHandoff: { target: { host: 'runner.example.com' } } };
  assert.equal(
    deliveries._artifactUrlFor('http://localhost:4173/demo/', snapshot),
    'http://runner.example.com:4173/demo/',
  );
  assert.equal(deliveries._artifactUrlFor('http://localhost:4173/demo/'), '');
  assert.equal(deliveries._artifactUrlFor('javascript:alert(1)', snapshot), '');
});

test('a recorded unfinished tool allows file viewing only in a passive history snapshot', () => {
  const deliveries = helper();
  const snapshot = { status: 'idle', tools: [{ state: 'running', after: 3 }] };
  assert.equal(deliveries.isSettled(snapshot), false);
  assert.equal(deliveries.isSettled({ ...snapshot, localReplica: true, execution: { readOnly: true } }), true);
});

test('the single-file card title opens its archived revision despite a same-size and same-time replacement', t => {
  const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'soduwork-card-revision-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'report.md'), at = new Date(1700000000000);
  const write = text => { fs.writeFileSync(file, text); fs.utimesSync(file, at, at); return fs.statSync(file); };
  const original = write('v1'), replacement = write('v2');
  assert.equal(original.size, replacement.size);
  assert.equal(original.mtimeMs, replacement.mtimeMs);

  const appended = [];
  const child = () => ({ dataset: {}, classList: { toggle() {} }, setAttribute() {}, removeAttribute() {},
    parentElement: { removeAttribute() {}, setAttribute() {} },
    appendChild() {}, replaceWith() {}, replaceChildren() {}, querySelector: child });
  const details = child(), card = { ...child(), querySelector: selector => selector === '.ndelivery-files' ? details : child() };
  const document = { createTextNode: textContent => ({ textContent }),
    createElement: tag => tag === 'section' ? card : child() };
  const message = { dataset: { deliveryCurrent: 'true', deliveryFinal: 'true', deliveryTurn: 'first' },
    ownerDocument: document, querySelector: () => null, querySelectorAll: () => [], appendChild: node => appended.push(node) };
  const root = { ownerDocument: document, querySelectorAll: selector => selector === '[data-delivery]' ? [] : [message] };
  const live = { primary: true, name: 'report.md', relative: 'report.md', artifactId: 'live',
    changedInTurn: true, at: replacement.mtimeMs, size: replacement.size };
  const archived = { ...live, artifactId: 'version:frozen', originalArtifactId: 'live',
    turnId: 'first', versionId: 'frozen', at: original.mtimeMs, size: original.size };
  const deliveries = helper(document);
  deliveries.decorate(root, [live, archived], 'chat', { status: 'idle',
    messages: [{ role: 'user', submissionId: 'first' }, { role: 'assistant' }] });
  assert.deepEqual(appended, [card]);
  assert.equal(details.hidden, true);
  assert.match(card.innerHTML, /data-open-app="version:frozen"/);
  assert.doesNotMatch(card.dataset.delivery, /"live"/);

  // A journal-verified website backup can precede the per-turn receipt.
  // Its independent export and the live result must share one presentation.
  appended.length = 0;
  message.dataset.deliveryArchiveIds = 'version:frozen version:second-page';
  const site = { ...live, kind: 'website', relative: 'index.html', name: 'index.html' };
  const backup = { ...site, artifactId: archived.artifactId, versionId: 'frozen', originalArtifactId: 'live',
    turnId: 'pi-archive:unassigned' };
  const other = { ...backup, artifactId: 'version:second-page', originalArtifactId: 'other', versionId: 'second-page',
    relative: 'p8.html', name: 'p8.html' };
  deliveries.decorate(root, [site, backup, other], 'chat', { status: 'idle' });
  assert.equal(appended.length, 1);
  assert.match(card.dataset.delivery, /version:frozen/);
  assert.match(card.dataset.delivery, /version:second-page/);
  assert.doesNotMatch(card.dataset.delivery, /"live"/);
});

test('an install card covers only its own unassigned package backups after reopening a conversation', () => {
  const draft = { artifactId: 'draft', pluginDraft: true, relative: 'shuttle-calendar/soduwork-plugin-draft.json',
    pluginDeliveryPaths: ['shuttle-calendar/ui/index.html', 'shuttle-calendar/ui/main.js'], at: 310 };
  const page = { artifactId: 'page', name: 'index.html', relative: draft.pluginDeliveryPaths[0],
    kind: 'website', primary: true, at: 250, size: 120, pluginRelativePath: 'ui/index.html' };
  const backup = { ...page, artifactId: 'version:ui', originalArtifactId: 'page', versionId: 'ui',
    versionHash: 'a'.repeat(64), turnId: 'pi-archive:ui', pluginRelativePath: undefined };
  function render(files, { localReplica = true, owned = false, referenced = false, install = true, draftFile = draft } = {}) {
    const cards = [];
    const child = () => ({ dataset: {}, classList: { toggle() {} }, setAttribute() {}, removeAttribute() {},
      appendChild() {}, replaceWith() {}, replaceChildren() {}, querySelector: child });
    const document = { createElement: child, createTextNode: textContent => ({ textContent }) };
    const rows = ['create', 'check-a', 'check-b'].map((turn, i) => ({ ownerDocument: document,
      dataset: { chatNode: 'message:' + (2 * i + 1), deliveryTurn: turn, deliveryCurrent: String(i === 2),
        deliveryFinal: 'true' }, querySelector: () => null, querySelectorAll: () => [], appendChild: card => cards.push(card) }));
    if (referenced) rows[0].dataset.deliveryArchiveIds = backup.artifactId;
    if (owned) rows[2].dataset.installOnly = 'true';
    const plugin = { dataset: { chatNode: 'plugin-draft:draft' }, closest: () => owned ? rows[2] : null };
    const root = { ownerDocument: document, appendChild: card => cards.push(card), querySelectorAll(selector) {
      if (selector === '.nplugin-draft[data-chat-node]') return install ? [plugin] : [];
      return selector === '.nmsg.ai' || selector === '.nmsg.ai,[data-task-stream]' ? rows : [];
    } };
    const messages = rows.flatMap((row, i) => [{ role: 'user', sentAt: 10 + 100 * i, submissionId: row.dataset.deliveryTurn },
      { role: 'assistant', done: true, completedAt: 90 + 100 * i }]);
    helper(document).decorate(root, [owned ? { ...draftFile, at: 260 } : draftFile, ...files], 'chat', { status: 'idle', localReplica, messages });
    return cards.map(card => card.innerHTML);
  }
  for (const localReplica of [false, true]) {
    const report = { artifactId: 'report', name: 'report.pdf', relative: 'report.pdf',
      kind: 'pdf', primary: true, at: 270, changedInTurn: true };
    const unresolved = { ...draft, pluginDeliveryPaths: undefined };
    assert.deepEqual(render([page], { localReplica, owned: true, draftFile: unresolved }), []);
    assert.match(render([page, report], { localReplica, owned: true })[0], /report\.pdf/);
    assert.deepEqual(render([page, backup], { localReplica }), []);
    assert.deepEqual(render([page, { ...backup, turnId: 'legacy-archive:ui' }], { localReplica, owned: true }), []);
    assert.match(render([page, backup], { localReplica, referenced: true })[0], /version:ui/);
  }
  assert.deepEqual(render([{ ...backup, pluginRelativePath: 'ui/index.html' }]), []);
  assert.deepEqual(render([backup], { owned: true }), []);
  assert.match(render([{ ...backup, at: 50 }], { owned: true })[0], /version:ui/);
  assert.match(render([backup])[0], /version:ui/);
  assert.match(render([{ ...page, pluginRelativePath: undefined }, backup])[0], /version:ui/);
  assert.match(render([page, backup], { install: false })[0], /version:ui/);
  for (const variant of [{ originalArtifactId: 'other' }, { relative: 'other/ui/index.html' },
    { at: 50 }, { size: 80 }, { pluginRelativePath: 'other/index.html' }, { userMessageIndex: 0 }, { turnId: 'create' }]) {
    assert.match(render([page, { ...backup, ...variant }])[0], /version:ui/, JSON.stringify(variant));
  }
  const older = { ...backup, versionId: 'old', artifactId: 'version:old', versionHash: 'b'.repeat(64) };
  const changed = { ...page, change: { after: { exists: true, path: page.relative, hash: backup.versionHash } } };
  assert.match(render([changed, older])[0], /version:old/);
  assert.deepEqual(render([changed, backup]), []);
  assert.equal(render([page, backup, older]).length, 2);
  const historical = render([page, backup, { ...older, turnId: 'create' }]);
  assert.equal(historical.length, 1);
  assert.match(historical[0], /version:old/);
});

for (const localReplica of [false, true]) {
  test(`named archived files retain their preview and grouped file actions in ${localReplica ? 'restored' : 'live'} chat`, () => {
    const image = Object.freeze({ kind: 'image', name: '插画.png', relative: '插画.png',
      primary: false, processEvidence: false, artifactId: 'version:art', originalArtifactId: 'live-art',
      versionId: 'art', turnId: 'first', userMessageIndex: 0, size: 300 });
    const secondary = [
      { artifactId: 'version:other-turn', turnId: 'second' }, { artifactId: 'version:preview', previewOf: 'page.html' },
      { artifactId: 'version:evidence', processEvidence: true }, { artifactId: 'version:asset', role: 'supporting' },
      { artifactId: 'version:unmentioned' }, { artifactId: 'version:command' },
      { artifactId: 'live-art', versionId: '' },
    ].map(row => ({ ...image, ...row }));
    const child = () => ({ dataset: {}, classList: { toggle() {} }, setAttribute() {}, removeAttribute() {},
      parentElement: { removeAttribute() {}, setAttribute() {} },
      appendChild() {}, replaceWith() {}, replaceChildren() {}, querySelector: child });
    const document = { createTextNode: textContent => ({ textContent }), createElement: child };
    const content = [], links = [];
    const message = { ownerDocument: document,
      dataset: { chatNode: 'message:1', deliveryCurrent: 'true', deliveryFinal: 'true', deliveryTurn: 'first' },
      querySelector: () => null,
      querySelectorAll: selector => selector === '.noutput-image' ? [preview] : links,
      appendChild: node => content.push(node),
      insertBefore(node, card) { content.splice(content.indexOf(node), 1); content.splice(content.indexOf(card), 0, node); },
    };
    const preview = { dataset: { outputImage: image.artifactId },
      closest: selector => selector === '.nmsg.ai,[data-task-stream]' ? message : null };
    for (const file of [image, ...secondary].filter(file => file.artifactId !== 'version:unmentioned')) {
      links.push({ dataset: { openApp: file.artifactId }, textContent: file.name,
        parentElement: { textContent: (file.artifactId === 'version:command' ? 'cat ' : '') + file.name },
        closest(selector) { return selector === '.nmsg.ai' ? message : selector === 'code' ? this.parentElement : null; } });
    }
    content.push(links[0], preview);
    const root = { ownerDocument: document, querySelectorAll: selector =>
      selector.includes('button.noutput-inline') ? links :
        ['.nmsg.ai', '.nmsg.ai,[data-task-stream]'].includes(selector) ? [message] : [] };
    const deliveries = helper(document);
    deliveries.decorate(root, [image, ...secondary], 'chat', { status: 'idle', localReplica,
      execution: { readOnly: localReplica }, messages: [{ role: 'user', submissionId: 'first' }, { role: 'assistant' }] });
    assert.equal(content.length, 3);
    const [filename, thumbnail, card] = content;
    assert.equal(filename.dataset.openApp, image.artifactId);
    assert.equal(thumbnail.dataset.outputImage, image.artifactId);
    assert.equal(card.className, 'ndelivery');
    assert.match(card.innerHTML, /data-open-app="version:art"/);
    assert.match(card.innerHTML, /data-delivery-reveal/);
    assert.match(card.innerHTML, /data-delivery-retry/);
    assert.doesNotMatch(card.dataset.delivery, /other-turn|preview|evidence|asset|unmentioned|command|live-art/);
    assert.equal(image.primary, false);

    const formats = [['site/index.html', 'website'], ['report.docx', 'document'], ['data.csv', 'spreadsheet'],
      ['brief.pdf', 'pdf'], ['song.mp3', 'audio'], ['slide.pptx', 'presentation'], ['files.zip', 'archive'],
      ['模型.stl', 'file']];
    const results = formats.map(([relative, kind], index) => ({ ...image, relative, name: path.basename(relative), kind,
      artifactId: 'version:' + kind, originalArtifactId: 'live-' + kind, versionId: kind, primary: index === 0 }));
    const other = { ...image, artifactId: 'version:outside', versionId: 'outside' };
    const ancillary = ['README.md', 'config.js', 'src/example.pdf', 'site/assets/banner.png', 'verify-shot2.png',
      'drafts/.private/notes.txt', 'images/vendor/sprite.gif', 'output/config.json', 'quoted.docx', 'withdrawn.pdf'].map((relative, index) =>
      ({ ...image, relative, name: path.basename(relative), artifactId: 'version:ancillary' + index }));
    for (const result of [...results, other, ...ancillary]) {
      links.push({ dataset: { openApp: result.artifactId, ...(result.kind === 'audio' ? { exactDestination: 'true' } : {}) },
        previousSibling: { textContent: result === other ? '/foreign/' : '' },
        textContent: result.kind === 'audio' ? 'Listen' : result.relative,
        closest: selector => selector === '.nmsg.ai' ? message :
          result.relative === 'quoted.docx' && selector.includes('blockquote') ||
          result.relative === 'withdrawn.pdf' && selector.includes('del,') ? {} : null });
    }
    content.splice(2);
    deliveries.decorate(root, [image, ...secondary, ...results, other, ...ancillary], 'chat', { status: 'idle', localReplica });
    assert.equal(content.length, 3);
    const bundle = content[2];
    assert.match(bundle.innerHTML, /data-delivery-archive/);
    for (const file of [image, ...results]) assert.ok(bundle.dataset.delivery.includes(file.artifactId));
    assert.doesNotMatch(bundle.dataset.delivery, /ancillary|version:outside|other-turn|preview|evidence|asset|unmentioned|command|live-art/);
  });
}

test('an old receipt for the website plus its preview cannot restore a ZIP on the single-file card', () => {
  const child = () => ({ dataset: {}, classList: { toggle() {} }, setAttribute() {},
    appendChild() {}, replaceWith() {}, replaceChildren() {}, querySelector: child });
  const details = child(), retry = child(), archive = child(), card = { ...child(),
    querySelector: selector => ({'.ndelivery-files': details, '[data-delivery-retry]': retry,
      '.ndelivery-actions [data-delivery-archive]': archive}[selector] || child()) };
  const document = { createTextNode: textContent => ({textContent}),
    createElement: tag => tag === 'section' ? card : child(), querySelectorAll: () => [card] };
  let mounted = false;
  const message = { dataset: {}, querySelector: () => null, querySelectorAll: () => [], appendChild() { mounted = true; } };
  const root = {ownerDocument: document, querySelectorAll: selector =>
    selector === '[data-delivery]' ? mounted ? [card] : [] : [message]};
  const website = {artifactId: 'site', name: 'index.html', size: 30, at: 1, changedInTurn: true, primary: true};
  const preview = {artifactId: 'shot', name: 'frame.png', size: 14, at: 1, primary: false, processEvidence: true};
  const oldFiles = [website, preview];
  const snapshot = {status: 'idle', deliverySync: {revision: 'old', currentTurn: true,
    artifactVersions: oldFiles.map(file => ({id: file.artifactId, size: file.size, at: file.at})),
    delivery: {id: 'old-zip', files: oldFiles.map(file => ({path: file.name}))}}};
  const deliveries = helper(document);
  deliveries.decorate(root, oldFiles, 'chat', snapshot);
  assert.equal(mounted, true);
  deliveries.hydrate(root, {api: {}, ref: 'chat', snapshot});
  assert.match(card.innerHTML, /data-open-app="site"/);
  assert.equal(details.hidden, true);
  assert.equal(archive.hidden, true);
  assert.equal(retry.title, '保存到资料库');
});

function receiptFixture() {
  const element = () => {
    const node = {dataset: {}, children: [], className: '', fields: new Map(),
      setAttribute() {}, removeAttribute() {}, appendChild(child) { this.children.push(child); child.parentElement = this; },
      append(...children) { children.forEach(child => this.appendChild(child)); },
      replaceWith() {}, replaceChildren() {},
      remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this); },
      querySelector(selector) { if (!this.fields.has(selector)) { const child = element(); child.parentElement = this; this.fields.set(selector, child); } return this.fields.get(selector); },
      querySelectorAll: () => []};
    node.classList = {toggle() {}, contains: value => node.className.split(' ').includes(value)};
    return node;
  };
  const document = {createElement: element, createTextNode: textContent => ({textContent})};
  const makeReply = (turn, mentioned, current) => ({ownerDocument: document, children: [],
    dataset: {deliveryTurn: turn, deliverySubmission: turn, deliveryFinal: 'true', deliveryCurrent: String(current)},
    appendChild(child) { this.children.push(child); child.parentElement = this; },
    querySelector(selector) { return selector === '.ndelivery' ? this.children.find(child => child.className === 'ndelivery') || null : null; },
    querySelectorAll(selector) { return selector === '.ndelivery' ? this.children.filter(child => child.className === 'ndelivery')
      : selector.includes('[data-open-app]') ? mentioned.map(openApp => ({dataset: {openApp}})) : []; }});
  const first = makeReply('first', ['old-md'], false), revised = makeReply('revision', ['old-md', 'new-html'], true);
  const replies = [first, revised];
  const root = {ownerDocument: document, querySelectorAll: selector => selector === '[data-delivery]'
    ? replies.flatMap(reply => reply.children).filter(child => child.dataset.delivery)
    : ['.nmsg.ai', '.nmsg.ai,[data-task-stream]'].includes(selector) ? replies : []};
  const files = [{artifactId: 'old-md', name: 'story.md', relative: 'story.md', primary: true, changedInTurn: false},
    {artifactId: 'new-html', name: 'story.html', relative: 'story.html', primary: true, changedInTurn: true}];
  const receipt = (turn, id, name) => ({artifactId: 'task-output:' + id, taskId: 'task', attachmentId: id,
    publishedTurnId: turn, relative: name, name, role: 'output', primary: true});
  const receipts = [receipt('first', 'md', 'story.md'), receipt('revision', 'html', 'story.html')];
  const api = helper(document), snapshot = {status: 'idle'};
  return {api, root, first, revised, files, receipts, receipt, snapshot};
}

test('matching published submissions retire an earlier mutable mixed card without changing inline links or historical receipts', () => {
  const f = receiptFixture();
  f.api.decorate(f.root, f.files, 'legacy', f.snapshot);
  const mixed = f.revised.querySelector('.ndelivery');
  assert.ok(mixed.dataset.delivery.includes('old-md') && mixed.dataset.delivery.includes('new-html'));
  const inputs = JSON.stringify([...f.files, ...f.receipts]);
  f.api.decorate(f.root, [...f.files, ...f.receipts], 'legacy', f.snapshot);
  assert.equal(f.revised.querySelector('.ndelivery'), null, 'the current reply must use its immutable HTML receipt');
  assert.equal(f.first.querySelector('.ndelivery'), null, 'the first reply remains available through its own immutable MD receipt');
  assert.equal(f.first.querySelectorAll('[data-open-app]')[0].dataset.openApp, 'old-md');
  assert.equal(f.revised.querySelectorAll('[data-open-app]')[0].dataset.openApp, 'old-md', 'inline historical links stay readable');
  assert.equal(JSON.stringify([...f.files, ...f.receipts]), inputs, 'selection must not rewrite receipt ownership or file metadata');
});

test('missing and unrelated submission receipts preserve the legacy local fallback', () => {
  for (const mode of ['unrelated', 'missing-submission', 'missing-attachment', 'missing-task', 'supporting', 'evidence']) {
    const f = receiptFixture(), receipt = f.receipt('revision', 'html', 'story.html');
    f.api.decorate(f.root, f.files, 'legacy', f.snapshot);
    const existing = f.revised.querySelector('.ndelivery');
    if (mode === 'unrelated') receipt.publishedTurnId = 'other-turn';
    if (mode === 'missing-submission') delete f.revised.dataset.deliverySubmission;
    if (mode === 'missing-attachment') delete receipt.attachmentId;
    if (mode === 'missing-task') delete receipt.taskId;
    if (mode === 'supporting') { receipt.primary = false; receipt.category = 'supporting'; }
    if (mode === 'evidence') { receipt.role = 'evidence'; receipt.processEvidence = true; }
    f.api.decorate(f.root, [...f.files, receipt], 'legacy', f.snapshot);
    assert.equal(f.revised.querySelector('.ndelivery'), existing, mode);
  }
});

test('a matching frozen business version retains its local file and folder actions after published receipts arrive', () => {
  const f = receiptFixture();
  const frozen = {...f.files[1], artifactId: 'version:html', versionId: 'html', turnId: 'revision', originalArtifactId: 'new-html'};
  f.api.decorate(f.root, [...f.files, frozen], 'frozen', f.snapshot);
  const existing = f.revised.querySelector('.ndelivery');
  assert.ok(existing);
  f.api.decorate(f.root, [...f.files, frozen, ...f.receipts], 'frozen', f.snapshot);
  assert.equal(f.revised.querySelector('.ndelivery'), existing);
  assert.match(existing.innerHTML, /data-open-app="version:html"/);
  assert.match(existing.innerHTML, /data-delivery-reveal/);
});

test('an archived process report cannot authorize a mutable mixed result for a published business turn', () => {
  const f = receiptFixture();
  f.api.decorate(f.root, f.files, 'report-only', f.snapshot);
  const report = {artifactId: 'version:report', versionId: 'report', turnId: 'revision', primary: false, processEvidence: true};
  f.api.decorate(f.root, [...f.files, report, ...f.receipts], 'report-only', f.snapshot);
  assert.equal(f.revised.querySelector('.ndelivery'), null);
});

test('passive history also defers a matched submission to its immutable receipt instead of mentioned workspace files', () => {
  const f = receiptFixture();
  const snapshot = {...f.snapshot, localReplica: true, execution: {readOnly: true}};
  f.api.decorate(f.root, f.files, 'passive', snapshot);
  assert.ok(f.revised.querySelector('.ndelivery'));
  f.api.decorate(f.root, [...f.files, ...f.receipts], 'passive', snapshot);
  assert.equal(f.revised.querySelector('.ndelivery'), null);
  assert.equal(f.root.querySelectorAll('[data-delivery]').length, 0, 'the filtered set cannot fall through to a root delivery');
});

test('a carried materialized card requires exact task and attachment proof to survive published authority', () => {
  for (const mode of ['exact', 'flag-only', 'other-task', 'other-attachment']) {
    const f = receiptFixture();
    f.api.decorate(f.root, [f.files[1]], 'materialized', f.snapshot);
    const existing = f.revised.querySelector('.ndelivery');
    Object.assign(f.files[1], {remoteMaterialized: true, cloudTaskId: 'task', remoteAttachmentId: 'html'});
    if (mode === 'flag-only') { delete f.files[1].cloudTaskId; delete f.files[1].remoteAttachmentId; }
    if (mode === 'other-task') f.files[1].cloudTaskId = 'other';
    if (mode === 'other-attachment') f.files[1].remoteAttachmentId = 'md';
    f.api.decorate(f.root, [...f.files, ...f.receipts], 'materialized', f.snapshot);
    assert.equal(f.revised.querySelector('.ndelivery'), mode === 'exact' ? existing : null, mode);
  }
});
