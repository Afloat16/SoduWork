'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const workspaces = require('../main/conversation/delivery-workspace.cjs');
const { open } = require('./fixture/pi-skill-model.cjs');

const drawing = '画一个小猫';
const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPgMvoAAAF2AS0I82MqAAAAAElFTkSuQmCC', 'base64');
const answer = content => ({ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' });
const write = (file, content) => ({ index: 0, finish_reason: 'tool_calls', delta: { role: 'assistant', tool_calls: [
  { index: 0, id: 'write-drawing', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: file, content }) } },
] } });
const bash = (id, command) => ({ index: 0, finish_reason: 'tool_calls', delta: { role: 'assistant', tool_calls: [
  { index: 0, id, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } },
] } });

async function setup(t, respond, { aliasProject = false, ...options } = {}, model = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-drawing-proof-'));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const cwd = aliasProject ? path.join(root, 'workspace-alias') : project;
  if (aliasProject) fs.symlinkSync(project, cwd, process.platform === 'win32' ? 'junction' : 'dir');
  const workspace = workspaces.allocate(cwd), draft = workspaces.ensure(cwd, workspace);
  const requests = [];
  try {
    const { session } = await open(t, root, { cwd, deliveryWorkspace: workspace, skillDirs: [], ...options }, {
      model, respond(body) {
        requests.push(body);
        return respond(requests.length, draft);
      },
    });
    return { session, requests, draft, cwd };
  } finally { t.after(() => fs.rmSync(root, { recursive: true, force: true })); }
}

for (const [name, reply] of [['a plain success claim', '画好了，已经完成。'],
  ['a description without a delivery claim', '小猫有橘色条纹，趴在窗台上看雨。'],
  ['a link to a nonexistent local file', '给你这只小猫：[打开成品](cat.png)']]) {
  test('an explicit drawing cannot complete on ' + name, async t => {
    const { session, requests, draft } = await setup(t, () => answer(reply));
    const result = await session.submit(drawing).completion;
    assert.equal(result.ok, false);
    assert.equal(result.snapshot.status, 'incomplete');
    assert.equal(requests.length, 2, 'One correction at most on a writable, tool-capable turn');
    assert.equal(result.snapshot.messages.filter(row => row.role === 'user').length, 1);
    assert.deepEqual(fs.readdirSync(draft), []);
  });
}

test('a style question and an honest model limitation can be answered without generating an image', async t => {
  const clarification = '你希望小猫是水彩风格，还是铅笔素描？';
  const limitation = 'This model cannot generate images. Here is an existing reference photo: [reference](https://example.invalid/cat.jpg).';
  const { session, requests } = await setup(t, count => answer(count === 1 ? clarification : limitation), {},
    { capabilityProfile: { toolCalling: { state: 'unsupported' } } });
  for (const prompt of [drawing, 'Draw a cat in watercolor.']) {
    const result = await session.submit(prompt).completion;
    assert.equal(result.ok, true, result.reason);
  }
  assert.equal(requests.length, 2);
  assert.ok(requests.every(request => !request.tools?.length));
});

test('a read-only turn cannot report a nonexistent drawing as completed', async t => {
  const { session, requests } = await setup(t, () => answer('完成了。[成品](cat.png)'), { readOnly: true });
  const result = await session.submit(drawing).completion;
  assert.equal(result.ok, false);
  assert.equal(requests.length, 1, 'A read-only session must not attempt a file-writing correction');
});

test('a drawing delivered as HTML keeps its website preview without an extra raster', async t => {
  const page = '<!doctype html><title>Flower</title><body>' + svg + '</body>';
  const { session, requests, draft } = await setup(t, (count, dir) => count === 1
    ? write(path.join(dir, 'flower.html'), page) : answer('已完成。[打开花朵](flower.html)'));
  const result = await session.submit('画一朵花，html格式').completion;
  assert.equal(fs.readFileSync(path.join(draft, 'flower.html'), 'utf8'), page);
  assert.equal(result.ok, true, result.reason);
  assert.equal(requests.length, 2, 'A finished HTML drawing needs no image recovery');
  const { items } = require('../main/conversation/artifact-runtime').snapshot(session);
  assert.ok(items.some(item => item.relative === 'flower.html' && item.primary && item.kind === 'website'));
});

for (const [name, file, content] of [['a stale link'], ['a standalone image', 'flower.svg', svg],
  ['a renamed text file', 'flower.html', 'not a page']]) {
  test('an HTML drawing cannot complete on ' + name, async t => {
    const { session, draft, requests } = await setup(t, (count, dir) => file && count === 1
      ? write(path.join(dir, file), content) : answer('已完成。[打开花朵](flower.html)'));
    if (!file) fs.writeFileSync(path.join(draft, 'flower.html'), '<!doctype html><main>Old</main>');
    const result = await session.submit('画一朵花，html格式').completion;
    assert.equal(result.ok, false);
    assert.match(result.reason, /HTML/);
    assert.equal(requests.length, file ? 2 : 1, 'Never retry an HTML request as an image request');
  });
}

test('separate HTML and SVG exports require both files in the same turn', async t => {
  const prompt = '画一朵花，分别输出 HTML 和 SVG 文件';
  for (const files of [['flower.svg'], ['flower.html'], ['flower.html', 'flower.svg']]) {
    const { session } = await setup(t, (count, dir) => {
      const file = files[count - 1];
      if (!file) return answer('已完成。[网页](flower.html) [图片](flower.svg)');
      const call = write(path.join(dir, file), file.endsWith('.svg') ? svg : '<!doctype html>' + svg);
      call.delta.tool_calls[0].id += '-' + count;
      return call;
    });
    const result = await session.submit(prompt).completion;
    assert.equal(result.ok, files.length === 2, files.join(', '));
    if (files.length === 1) assert.match(result.reason, files[0] === 'flower.svg' ? /HTML/ : /本地图片/);
  }
});

test('a drawing made in HTML still needs the requested PNG export', async t => {
  const { session, requests } = await setup(t, (count, dir) => count === 1
    ? write(path.join(dir, 'flower.html'), '<!doctype html>' + svg) : answer('已完成。[打开花朵](flower.html)'));
  const result = await session.submit('画一朵花，用 HTML 画布，导出 PNG').completion;
  assert.equal(result.ok, false);
  assert.match(result.reason, /本地图片/);
  assert.equal(requests.length, 2);
});

test('a named raster needs decodable image evidence from the current turn', async t => {
  const { session, draft, requests } = await setup(t, (count, dir) => count === 1
    ? write(path.join(dir, 'cat.png'), '\0invalid PNG') : answer('小猫已经画好。[成品](cat.png)'));
  const result = await session.submit(drawing).completion;
  assert.equal(fs.readFileSync(path.join(draft, 'cat.png'), 'utf8'), '\0invalid PNG');
  assert.equal(result.ok, false);
  assert.equal(requests.length, 2, 'The successful write must not be replayed');
});

test('an older deliverable and a fresh verification screenshot cannot satisfy a new drawing request', async t => {
  const { session, draft, requests } = await setup(t, (count, dir) => {
    if (count === 1) return write(path.join(dir, 'notes.txt'), 'Checked the preview.');
    const evidence = path.join(dir, '.soduwork', 'evidence');
    fs.mkdirSync(evidence, { recursive: true });
    fs.writeFileSync(path.join(evidence, 'check.png'), png);
    return answer('小猫创作完成。[原图](cat.png)');
  });
  fs.writeFileSync(path.join(draft, 'cat.png'), png);
  const result = await session.submit(drawing).completion;
  assert.ok(session.deliveryFileChanges.files.some(row => row.path === '.soduwork/evidence/check.png'));
  assert.ok(session.deliveryFileChanges.files.every(row => row.path !== 'cat.png'));
  assert.equal(result.ok, false);
  assert.equal(requests.length, 2);
});

test('a verified first-pass local drawing completes even when the answer does not mention its filename', async t => {
  const { session, draft, requests } = await setup(t, (count, dir) => count === 1
    ? write(path.join(dir, 'cat.svg'), svg) : answer('成品在这里。'));
  const result = await session.submit(drawing).completion;
  assert.equal(result.ok, true, result.reason);
  assert.equal(fs.readFileSync(path.join(draft, 'cat.svg'), 'utf8'), svg);
  assert.equal(requests.length, 2, 'The native tool result completes the first model turn');
});

test('a newly drawn raster cited in the reserved directory opens through the preview index', async t => {
  const relative = '.soduwork/evidence/tree.png';
  const { session, requests } = await setup(t, (count, dir) => {
    if (count === 1) return write('tree.js', [
      "const fs = require('node:fs');",
      "const drawImage = () => Buffer.from('" + png.toString('base64') + "', 'base64');",
      'fs.mkdirSync(' + JSON.stringify(path.dirname(path.join(dir, relative))) + ', { recursive: true });',
      'fs.writeFileSync(' + JSON.stringify(path.join(dir, relative).split(path.sep).join('/')) + ', drawImage());',
    ].join('\n'));
    if (count === 2) return bash('draw', 'node tree.js');
    return answer('树画好了，成品在 `' + relative + '`。');
  });
  const result = await session.submit('画一棵树').completion;
  assert.ok(session.deliveryFileChanges.files.some(row => row.path === relative));
  assert.equal(result.ok, true, result.reason);
  assert.equal(requests.length, 3);
  assert.match(result.snapshot.messages.at(-1).blocks[0].text, /\[tree\.png\]\(\.soduwork\/evidence\/tree\.png\)/);
  const runtime = require('../main/conversation/artifact-runtime');
  const item = runtime.snapshot(session).items.find(file => file.relative === relative);
  assert.equal(item.processEvidence, true);
  assert.equal(item.primary, false);
  const visible = runtime.decorate(session.ref, { items: [item] });
  assert.equal(require('../components/panels/chat-output-links').fileTarget(relative, visible)?.artifactId, item.artifactId);
  const image = await runtime.action(session, session.ref, item.artifactId, 'image-full', {});
  assert.equal(image.ok, true, image.reason);
  assert.deepEqual(Buffer.from(image.data, 'base64'), png);
});

test('a reserved drawing needs an explicit reference, a matching drawing operation and current bytes', async t => {
  const journal = require('../main/conversation/file-change-journal');
  const { verify } = require('../main/pi-session/drawing-delivery.cjs');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'drawing-evidence-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'temp', 'chat-abcdef-1234');
  const relative = '.soduwork/evidence/tree.png';
  fs.mkdirSync(path.dirname(path.join(cwd, relative)), { recursive: true });
  const workspaceBinding = { ...require('../main/conversation/workspace-binding.cjs').capture(cwd), scratchRef: path.basename(cwd) };
  const scan = () => journal.snapshot(cwd, { scratchWorkRoot: root, workspaceBinding });
  const before = await scan();
  fs.writeFileSync(path.join(cwd, relative), png);
  const changes = journal.compare(before, await scan(), { turnId: 'one' });
  const reply = '树画好了，成品在 [tree.png](' + relative + ')。';
  const draw = "img = Image.new('RGB', (1,1))\nimg.save('" + relative + "')";
  function check(text, content, fileChanges = changes, extra = [], result = '') {
    const tools = [
      { name: 'write', state: 'done', args: { path: 'tree.py', content } },
      { name: 'bash', state: 'done', args: { command: 'python3 tree.py' }, result },
      ...extra,
      { name: 'read', state: 'done', args: { path: relative } },
    ];
    const messages = [{ role: 'assistant', blocks: [{ kind: 'text', text }] }];
    const handle = { outputSnapshotAsync: async () => ({ files: [], fileChanges }) };
    return verify({ opts: {}, handle, outputRoot: cwd, effectiveCwd: cwd, acc: { state: { tools, messages } } },
      0, 0, '画一棵树', () => false);
  }
  assert.deepEqual(await check(reply, draw), { link: '' });
  assert.ok(await check('![tree](' + relative + ')', draw));
  assert.equal(await check('![截图](' + relative + ')', draw), null);
  assert.equal(await check(reply.replace('tree.png]', '验证截图]'), draw), null);
  assert.equal(await check(reply.replace(relative, 'tree.png'), draw), null);
  assert.equal(await check(reply, "page.screenshot(path='" + relative + "')"), null);
  assert.equal(await check(reply, draw, changes, [
    { name: 'screenshot', state: 'done', args: { path: relative } },
  ]), null);
  assert.equal(await check(reply, "shutil.copy('photo.png', '" + relative + "')"), null);
  assert.equal(await check(reply, "render()\nshutil.copy('photo.png', '" + relative + "')"), null);
  const pillow = [
    'from pathlib import Path',
    'from PIL import Image, ImageDraw',
    '# Save the drawing in the screenshot folder',
    "img = Image.new('RGB', (160,120), 'white')",
    "ImageDraw.Draw(img).rectangle((0,0,10,10), fill='green')",
  ].join('\n') + '\n';
  const pathScript = pillow + "out = Path('.soduwork') / 'evidence' / 'tree.png'\nimg.save(out)\nImage.open(out).verify()";
  assert.deepEqual(await check(reply, pathScript), { link: '' });
  const dynamic = pillow + "out = Path.cwd() / '.soduwork' / 'evidence' / ('tree' + '.png')\nimg.save(out)\nprint(out)";
  assert.deepEqual(await check(reply, dynamic, changes, [], path.join(cwd, relative)), { link: '' });
  assert.equal(await check(reply, dynamic, changes, [], 'other.png'), null);
  assert.equal(await check(reply, dynamic, changes, [
    { name: 'bash', state: 'done', args: { command: 'ls ' + relative }, result: relative },
  ]), null, 'A separate inspection cannot supply the computed path');
  assert.equal(await check(reply, "shutil.copy('photo.png', '" + relative + "')", changes, [
    { name: 'write', state: 'done', args: { path: 'tree.py', content: draw } },
  ]), null, 'A later script revision cannot prove an earlier invocation');
  const other = pillow + "img.save('other.png')\n";
  for (const transfer of [
    "shutil.copy('photo.png', '" + relative + "')",
    "Image.open('photo.png').save('" + relative + "')",
    "Path('" + relative + "').write_bytes(Path('photo.png').read_bytes())",
    "page.screenshot(path='" + relative + "')",
  ]) assert.equal(await check(reply, other + transfer, changes, [], relative), null, transfer);
  assert.equal(await check(reply, draw, { ...changes, truncated: true }), null);
  assert.equal(await check(reply, draw, { ...changes, files: [] }), null);
  assert.equal(await check(reply, draw, { ...changes, cwd: root }), null);
  assert.equal(await check(reply, draw, { ...changes, files: changes.files.map(row => ({
    ...row, after: { ...row.after, hash: '0'.repeat(64) },
  })) }), null);
});

for (const fresh of [false, true]) test(fresh ? 'a new drawing can be staged by copying its verified bytes' :
  'copying and inspecting an existing image cannot fulfill an original drawing request', async t => {
  const { session, draft, cwd, requests } = await setup(t, (count, dir) => {
    const dest = '.soduwork-drafts/' + path.basename(dir) + '/cat.svg';
    if (fresh && count === 1) return write('source.svg', svg);
    const step = count - Number(fresh);
    if (step === 1) return bash('stage', 'cp source.svg ' + dest);
    if (step === 2) return bash('inspect', 'ls -l ' + dest);
    return answer('Here is your cat: [cat.svg](cat.svg)');
  }, { aliasProject: true });
  if (!fresh) fs.writeFileSync(path.join(cwd, 'source.svg'), svg);
  const result = await session.submit('Draw a cat.').completion;
  assert.equal(fs.readFileSync(path.join(draft, 'cat.svg'), 'utf8'), svg);
  assert.ok(result.snapshot.tools.every(tool => !tool.isError));
  assert.equal(requests.length, fresh ? 4 : 3);
  assert.equal(result.ok, fresh, result.reason);
});
