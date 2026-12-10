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
  const child = () => ({ dataset: {}, classList: { toggle() {} }, setAttribute() {},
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
