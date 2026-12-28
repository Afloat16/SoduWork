const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('./renderer-source.cjs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const attachments = require('../main/pi-session/attachments');

test('conversation attachments are copied to the configured session input directory', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-attachments-'));
  const sourceDir = path.join(root, 'source');
  const cwd = path.join(root, 'work');
  fs.mkdirSync(sourceDir); fs.mkdirSync(cwd);
  const source = path.join(sourceDir, '需求原稿.md');
  fs.writeFileSync(source, '# 真实需求', 'utf8');
  try {
    const managed = path.join(root, 'managed');
    const result = await attachments.stage(cwd, [{ name: '需求?.md', path: source }], { stagingDir: managed });
    assert.equal(result.files.length, 1);
    assert.equal(result.warnings.length, 0);
    assert.equal(attachments.inside(cwd, result.files[0].path), false);
    assert.equal(fs.readFileSync(result.files[0].path, 'utf8'), '# 真实需求');
    assert.ok(attachments.inside(managed, result.files[0].path));
    assert.match(attachments.prompt(result.files), /用户在开始本次会话时提供/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('folders are accepted by reference instead of being rejected', async () => {
  /*
   * Accept folders as explicit path references without copying their trees or rejecting the
   * entire message.
   */
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-att-dir-'));
  const cwd = path.join(root, 'work');
  const dir = path.join(root, 'build-ui');
  fs.mkdirSync(cwd); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x', 'utf8');
  try {
    const result = await attachments.stage(cwd, [{ name: 'build-ui', path: dir }]);
    assert.equal(result.warnings.length, 0);          // Do not reject the whole send.
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0].kind, 'dir');
    assert.equal(result.files[0].path, path.resolve(dir));   // Reference the original directory without copying.
    assert.equal(fs.existsSync(path.join(cwd, '.soduwork-inputs')), false);
    const text = attachments.prompt(result.files);
    assert.match(text, /（文件夹）/);
    assert.match(text, /直接列目录/);
    const imgs = await attachments.images(result.files); // Never route directories through image handling.
    assert.equal(imgs.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('files already inside the chosen workspace are copied before model access', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-workspace-'));
  const source = path.join(cwd, '现有资料.txt');
  fs.writeFileSync(source, 'source', 'utf8');
  try {
    const result = await attachments.stage(cwd, [{ name: '现有资料.txt', path: source }]);
    assert.notEqual(result.files[0].path, source);
    assert.equal(attachments.inside(cwd, result.files[0].path), false);
    const temporary = path.dirname(result.files[0].path);
    assert.match(path.basename(temporary), /^soduwork-inputs-/);
    t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
    assert.deepEqual(fs.readdirSync(cwd), ['现有资料.txt']);
    assert.equal(fs.readFileSync(result.files[0].path, 'utf8'), 'source');
    fs.writeFileSync(result.files[0].path, 'model changed', 'utf8');
    assert.equal(fs.readFileSync(source, 'utf8'), 'source');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('external inputs for a chosen workspace use managed sidecar storage', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-sidecar-'));
  const cwd = path.join(root, 'project');
  const inputDir = path.join(root, 'managed', '.soduwork-inputs');
  const source = path.join(root, 'brief.txt');
  fs.mkdirSync(cwd); fs.writeFileSync(source, 'brief', 'utf8');
  try {
    const result = await attachments.stage(cwd, [{ name: 'brief.txt', path: source }], { stagingDir: inputDir });
    assert.equal(result.files.length, 1);
    assert.equal(attachments.inside(cwd, result.files[0].path), false);
    assert.equal(attachments.inside(inputDir, result.files[0].path), true);
    assert.equal(fs.existsSync(path.join(cwd, '.soduwork-inputs')), false);
    assert.equal(result.files[0].relative, result.files[0].path);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

});
test('pasted binary images are staged and forwarded to the model without exposing a source path', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-paste-'));
  const cwd = path.join(root, 'work');
  fs.mkdirSync(cwd);
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
  try {
    const result = await attachments.stage(cwd, [{
      name: '粘贴图片.png', type: 'image/png', data: new Uint8Array(bytes),
    }], { stagingDir: path.join(root, 'managed') });
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0].mimeType, 'image/png');
    assert.equal(attachments.inside(path.join(root, 'managed'), result.files[0].path), true);
    assert.deepEqual(fs.readdirSync(cwd), []);
    assert.deepEqual(fs.readFileSync(result.files[0].path), bytes);
    const images = await attachments.images(result.files);
    assert.equal(images.length, 1);
    assert.equal(images[0].mimeType, 'image/png');
    assert.equal(Buffer.from(images[0].data, 'base64').equals(bytes), true);
    const preview = await attachments.readImage(result.files[0].path);
    assert.equal(preview.mimeType, 'image/png');
    assert.equal(preview.data.equals(bytes), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('non-SVG image MIME types reach visual analysis while previews stay safe', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-arbitrary-image-'));
  const cwd = path.join(root, 'work');
  fs.mkdirSync(cwd);
  const bytes = Buffer.from('image bytes');
  try {
    const result = await attachments.stage(cwd, [{
      name: 'diagram.tiff', type: 'image/tiff', data: new Uint8Array(bytes),
    }, {
      name: 'diagram.svg', type: 'image/svg+xml', data: new Uint8Array(bytes),
    }], { stagingDir: path.join(root, 'managed') });
    const images = await attachments.images(result.files);
    assert.equal(images.length, 1);
    assert.equal(images[0].mimeType, 'image/tiff');
    assert.equal(Buffer.from(images[0].data, 'base64').equals(bytes), true);
    await assert.rejects(() => attachments.readImage(result.files[0].path));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('sent image attachments render as clickable previews even when clipboard MIME is missing', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'components', 'panels',
    'conversation-attachments.js'), 'utf8');
  const context = { window: {} };
  vm.runInNewContext(source, context);
  const api = context.window.ConversationAttachments;
  const html = api.messageHtml([{
    name: '审计证据.jpg', type: '', size: 2048, previewRef: 'att1.preview',
  }]);
  assert.match(html, /data-catt-message-image='att1\.preview'/);
  assert.match(html, /nuser-att-image/);
  assert.match(html, /点击查看大图/);
  assert.match(html, /2\.0 KB/);
});

function historyThumbnails() {
  let observer, scope = 'viewer';
  const handlers = {};
  const context = { window: {
    addEventListener(type, handler) { handlers[type] = handler; },
    SoduWorkAPI: { taskStorageKey: () => scope },
    IntersectionObserver: class {
      constructor(notify) { this.notify = notify; this.observed = new Set(); observer = this; }
      observe(target) { this.observed.add(target); }
      unobserve(target) { this.observed.delete(target); }
      disconnect() { this.observed.clear(); }
      show(nodes, isIntersecting = true) { this.notify(nodes.map(target => ({ target, isIntersecting }))); }
    },
  } };
  for (const file of ['chat-media.js', 'conversation-attachments.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'components/panels', file), 'utf8'), context);
  }
  const card = token => ({ token, isConnected: true, dataset: {}, classList: { add() {}, remove() {} },
    image: { hidden: true, removeAttribute(name) { delete this[name]; } },
    getAttribute() { return this.token; }, querySelector() { return this.image; } });
  const nodes = Array.from({ length: 24 }, (_, i) => card('att.' + i));
  const calls = [], flush = () => new Promise(resolve => setImmediate(resolve));
  const options = { ref: 'history', api: { attachmentImage(ref, token, mode) {
    assert.equal(ref, 'history'); assert.equal(mode, 'thumbnail');
    return new Promise(resolve => calls.push({ token, resolve }));
  } } };
  const hydrate = () => context.window.ConversationAttachments.hydrateMessageImages({ querySelectorAll: () => nodes }, options);
  return { nodes, calls, card, flush, hydrate, get observer() { return observer; },
    changeViewer() { scope = 'another-viewer'; },
    reset() { context.window.ConversationAttachments.resetMessageImages(); },
    scopeChanged() { handlers['soduwork-data-scope-changed'](); } };
}

test('history thumbnails skip distant rows, bound reads and retain cached pixels on repaint', async () => {
  const f = historyThumbnails();
  const { nodes, calls, card, flush, hydrate } = f;
  hydrate(); hydrate(); await flush();
  const { observer } = f;
  assert.equal(calls.length, 0);
  assert.equal(observer.observed.size, nodes.length);
  observer.show(nodes.slice(0, 8)); await flush();
  assert.deepEqual(calls.map(x => x.token), ['att.0', 'att.1', 'att.2', 'att.3']);
  observer.show(nodes.slice(4, 6), false);
  nodes[6].isConnected = false;
  nodes[7].token = 'replaced';
  observer.show(nodes.slice(-2));
  const reply = { ok: true, mimeType: 'image/png', data: 'AA==' };
  calls[0].resolve(reply); await flush();
  assert.deepEqual(calls.slice(4).map(x => x.token), ['att.22']);
  assert.equal(nodes[0].image.src, 'data:image/png;base64,AA==');
  nodes[0].isConnected = false;
  nodes[0] = card('att.0');
  hydrate(); await flush();
  assert.equal(nodes[0].image.hidden, false, 'a warm thumbnail needs no observer tick or queue slot');
  assert.equal(calls.length, 5);
  nodes[1].isConnected = false;
  nodes[2].token = 'updated';
  calls[1].resolve(reply); calls[2].resolve(reply); await flush();
  assert.equal(nodes[1].image.hidden, true);
  assert.equal(nodes[2].image.hidden, true);
  assert.deepEqual(calls.slice(5).map(x => x.token), ['att.23']);
  f.changeViewer();
  calls.forEach(call => call.resolve(reply)); await flush();
  assert.equal(nodes[23].image.hidden, true);
  hydrate();
  assert.equal(nodes[0].image.src, undefined, 'a reused node cannot retain another account’s pixels');
  observer.show([nodes[0], nodes[4]]); await flush();
  assert.deepEqual(calls.slice(6).map(x => x.token), ['att.0', 'att.4']);
  calls.slice(6).forEach(call => call.resolve(reply)); await flush();
  assert.equal(nodes[4].image.src, 'data:image/png;base64,AA==');
});

test('leaving a conversation releases offscreen thumbnail targets and isolates late reads from the next view', async () => {
  for (const action of ['reset', 'scopeChanged']) {
    const f = historyThumbnails();
    const reply = { ok: true, mimeType: 'image/png', data: 'AA==' };
    f.hydrate();
    const old = f.observer;
    old.show(f.nodes.slice(0, 5)); await f.flush();
    f.calls[0].resolve(reply); await f.flush();
    assert.equal(old.observed.size, 19);
    assert.equal(f.nodes[0].image.hidden, false);
    f[action]();
    assert.equal(old.observed.size, 0);
    f.hydrate();
    assert.equal(f.nodes[0].image.hidden, true, 'pixels from the previous view must not be reused');
    f.observer.show(f.nodes.slice(0, 4)); await f.flush();
    assert.equal(f.calls.length, 9, 'the new view has all four slots while four old reads are still pending');
    for (const call of f.calls.slice(1, 5)) call.resolve(reply);
    await f.flush();
    assert.equal(f.nodes[1].image.hidden, true);
    for (const call of f.calls.slice(5)) call.resolve({ ...reply, data: 'AQ==' });
    await f.flush();
    assert.equal(f.nodes[1].image.src, 'data:image/png;base64,AQ==');
  }
});

test('sent files expose the action for their type and send only the active handle and recorded reference', async () => {
  const context = { window: {} };
  for (const source of ['core/input-attachment-types.js', 'components/panels/conversation-attachments.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', source), 'utf8'), context);
  }
  const attachments = context.window.ConversationAttachments;
  const file = { name: 'annual report.PDF', previewRef: 'att1.fixture' };
  for (const name of ['Memo.docx', 'old.doc', 'My File.xlsx', 'slides.ppt', 'input.txt', file.name]) {
    const html = attachments.messageHtml([{ ...file, name }]);
    assert.match(html, /<button[^>]+data-catt-message-file='att1\.fixture'/);
    assert.match(html, /title='打开附件'/);
  }
  for (const name of ['archive.zip', 'script.exe', 'disguised.PDF.cmd', 'active.html', 'macro.docm', 'README']) {
    const html = attachments.messageHtml([{ ...file, name }]);
    assert.match(html, /<button[^>]+data-catt-message-file='att1\.fixture'/);
    assert.match(html, /title='打开文件位置'/);
  }
  assert.doesNotMatch(attachments.messageHtml([{ name: file.name }]), /<button/);
  assert.doesNotMatch(attachments.messageHtml([{ ...file, kind: 'dir' }]), /<button/);
  assert.doesNotMatch(attachments.messageHtml([{ name: 'secret.pdf', path: '/private/input.pdf' }]), /<button|\/private/);
  const calls = [], notices = [];
  const node = { getAttribute: key => key === 'data-catt-message-file' ? file.previewRef : '' };
  let active = true, gate;
  const options = { ref: 'history-handle', say: text => notices.push(text), isCurrent: () => active,
    api: { openInputAttachment(ref, token) { calls.push([ref, token]); return gate || { ok: false, reason: 'Moved' }; } } };
  await attachments.openMessageFile(node, options);
  assert.deepEqual(calls, [['history-handle', file.previewRef]]);
  assert.deepEqual(notices, ['Moved']);
  const delayed = Promise.withResolvers();
  gate = delayed.promise;
  const pending = attachments.openMessageFile(node, options);
  active = false;
  delayed.resolve({ ok: false, reason: 'Late' });
  await pending;
  await attachments.openMessageFile(node, options);
  assert.equal(calls.length, 2);
  assert.deepEqual(notices, ['Moved']);
});

test('sent image reads and clipboard actions stay on the originating chat during a delayed view change', async () => {
  const overlays = [], windowEvents = new Map();
  const document = {
    createElement() {
      return { body: { innerHTML: '' }, isConnected: false,
        addEventListener(name, callback) { this[name] = callback; },
        querySelector(selector) { return selector === '.catt-preview-body' ? this.body : { focus() {} }; },
        remove() { this.isConnected = false; },
      };
    },
    addEventListener() {}, removeEventListener() {},
    body: { appendChild(node) { node.isConnected = true; overlays.push(node); } },
  };
  const context = { window: { addEventListener: (name, callback) => windowEvents.set(name, callback) }, document, setTimeout() {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../components/panels/conversation-attachments.js'), 'utf8'), context);
  const token = 'att1.image';
  const image = { getAttribute: key => key === 'data-catt-message-image' ? token : '' };
  const calls = [], reply = { ok: true, data: 'aW1hZ2U=', mimeType: 'image/png' };
  let gate, current = true;
  const api = {
    attachmentImage(...args) { calls.push(args); return gate || reply; },
    copyAttachmentImage(...args) { calls.push(args); return { ok: true }; },
  };
  const attachments = context.window.ConversationAttachments;
  const open = (ref = 'reopened') => attachments.openMessageImage(image, {
    ref, api, isCurrent: () => current,
  });
  await open();
  const [overlay] = overlays;
  assert.match(overlay.body.innerHTML, /data:image\/png;base64,aW1hZ2U=/);
  const copy = { classList: { add() {} }, querySelector() { return {}; } };
  const click = () => overlay.click({ target: { closest: selector => selector === '[data-catt-preview-copy]' ? copy : null } });
  await click();
  assert.deepEqual(calls, [['reopened', token, 'full'], ['reopened', token]]);
  current = false;
  copy.disabled = false;
  await click();
  assert.equal(overlay.isConnected, false);
  assert.equal(calls.length, 2);

  const delayed = Promise.withResolvers();
  gate = delayed.promise;
  current = true;
  const pending = open();
  const fromA = overlays.at(-1);
  attachments.closeMessagePreview();
  assert.equal(fromA.isConnected, false);
  gate = null;
  await open('new-chat');
  const fromB = overlays.at(-1);
  current = false;
  delayed.resolve(reply);
  assert.equal(await pending, false);
  assert.equal(fromA.body.innerHTML, '');
  assert.equal(fromB.isConnected, true);
  assert.match(fromB.body.innerHTML, /data:image\/png;base64,aW1hZ2U=/);
  windowEvents.get('soduwork-data-scope-changed')();
  assert.equal(fromB.isConnected, false);
});

test('attachment tray does not add instructional copy below the file chips', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'components', 'panels',
    'conversation-attachments.js'), 'utf8');
  const context = { window: {} };
  vm.runInNewContext(source, context);
  const hint = context.window.ConversationAttachments.understandingHint;
  assert.equal(typeof hint, 'function');
  assert.equal(hint(1, ''), '');
  assert.equal(hint(2, ''), '');
  assert.equal(hint(1, '请汇总'), '');
  assert.equal(hint(0, ''), '');
  assert.doesNotMatch(hint(2, ''), /已理解|已读取正文/);
});

test('attachment hint follows later typing without changing the attachment rail layout', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'components', 'panels',
    'conversation-attachments.js'), 'utf8');
  const context = { window: {} };
  vm.runInNewContext(source, context);
  const events = {};
  const input = { value: '', addEventListener(name, handler) { events[name] = handler; } };
  const hint = { hidden: true, textContent: '' };
  const tray = { innerHTML: '', classList: { toggle() {} }, addEventListener() {} };
  const picker = context.window.ConversationAttachments.create({ input, tray,
    materialHint: true, hint, onChange() {} });
  picker.add([
    new File(['steps'], '步骤.txt', { type: 'text/plain' }),
    new File(['data'], '数据.txt', { type: 'text/plain' }),
  ]);
  assert.equal(hint.hidden, true);
  assert.equal(hint.textContent, '');
  input.value = '只处理第二张表';
  events.input({ isComposing: false });
  assert.equal(hint.textContent, '');
  assert.equal(hint.hidden, true);
});

test('initial and follow-up composers accept clipboard files and forward attachment payloads', () => {
  const root = path.join(__dirname, '..');
  const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');
  const desk = read('desk.html');
  const picker = read('components', 'panels', 'conversation-attachments.js');
  const compose = read('components', 'panels', 'panels-compose.js');
  const workActions = read('components', 'panels', 'panels-compose-work-actions.js');
  const chat = read('components', 'panels', 'panels-chat.js');
  const chatActions = read('components', 'panels', 'panels-chat-work-actions.js');
  const preload = read('preload.js');
  assert.match(desk, /conversation-attachments.css/);
  assert.match(desk, /conversation-attachments.js/);
  assert.match(picker, /clipboardData/);
  assert.match(picker, /event\.preventDefault\(\); add\(files, 'paste'\)/);
  assert.match(picker, /async function openMessageImage/);
  assert.match(picker, /async function copyImageFile/);
  assert.match(picker, /createImageBitmap/);
  assert.match(picker, /copyAttachmentImage/);
  assert.match(picker, /hydrateMessageImages/);
  assert.match(picker, /item.kind === 'file'/);
  assert.match(picker, /input\.addEventListener\('paste'/);
  assert.match(picker, /arrayBuffer/);
  assert.match(picker, /async function analysis\(\)/);
  assert.match(picker, /ANALYSIS_MAX_FILES/);
  assert.match(picker, /item\.mode = 'text'/);
  assert.match(picker, /item\.mode = image \? 'image' : 'document'/);
  assert.match(picker, /item\.mode = 'metadata'/);
  assert.match(compose, /await (?:ctx\.)?_attachments.refs/);
  assert.match(compose, /ComposeWorkActions\.route\(/);
  assert.match(workActions, /await attachments\.analysis\(\)/);
  assert.match(chatActions, /await o\.attachments\.analysis\(\)/);
  assert.match(chat, /const submissionRef = retainedRef \|\| (?:ctx\.)?_ref/);
  assert.match(chat, /ConversationAttachments\.openMessageImage/);
  assert.match(chat, /ConversationAttachments\.hydrateMessageImages/);
  assert.match(chat, /ConversationAttachments\?\.resetMessageImages\?\.\(\)/);
  assert.match(chat, /const turnOptions = \{\s*plugins: resolvedPlugins,\s*sentAt,\s*projectId:/);
  assert.match(chat, /api\.send\(submissionRef, text, attachmentRefs, turnOptions\)/);
  assert.match(preload, /pi-session-send', ref, text, attachments/);
  assert.match(preload, /pi-session-attachment-image/);
  assert.match(preload, /pi-session-copy-attachment-image/);
});

test('concurrent attachments with identical names retain both payloads outside the project', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-parallel-inputs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project'), stagingDir = path.join(root, 'managed');
  fs.mkdirSync(cwd);
  const stage = data => attachments.stage(cwd, [{ name: 'same.txt', data: Buffer.from(data) }], { stagingDir });
  const [a, b] = await Promise.all([stage('first'), stage('second')]);
  assert.notEqual(a.files[0].path, b.files[0].path);
  assert.equal(fs.readFileSync(a.files[0].path, 'utf8'), 'first');
  assert.equal(fs.readFileSync(b.files[0].path, 'utf8'), 'second');
  assert.deepEqual(fs.readdirSync(cwd), []);
});
