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
