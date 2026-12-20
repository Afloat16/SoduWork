'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const attachments = require('../main/pi-session/attachments');

const xml = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><text>向量图</text></svg>';
async function stage(t, items) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-svg-materials-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = await attachments.stage(root, items, { stagingDir: path.join(root, 'inputs') });
  assert.deepEqual(result.warnings, []);
  return result.files;
}

test('SVG preview rejects stale or oversized files before decoding', async t => {
  const [file] = await stage(t, [{ name: 'good.svg', data: Buffer.from(xml) }]);
  await assert.rejects(attachments.readImage(file.path, () => false), /已变化/);
  fs.truncateSync(file.path, attachments.IMAGE_BYTES + 1);
  await assert.rejects(attachments.readImage(file.path), /20 MB/);
});

test('attachment previews request rasterization only after checking the file, and recheck before returning', async t => {
  const [file] = await stage(t, [{ name: 'clipboard', type: 'image/svg+xml', data: Buffer.from(xml) }]);
  const preview = require('../main/svg-preview.cjs');
  const pixels = Buffer.from('isolated decoder output');
  let calls = 0;
  t.mock.method(preview, 'renderSvg', async bytes => {
    assert.equal(bytes.toString(), xml);
    if (++calls === 2) fs.appendFileSync(file.path, 'changed');
    return { mimeType: 'image/png', data: pixels.toString('base64') };
  });
  await assert.rejects(attachments.readImage(file.path, () => false), /已变化/);
  assert.equal(calls, 0);
  const result = await attachments.readImage(file.path);
  assert.deepEqual(result.data, pixels);
  assert.equal(result.mimeType, 'image/png');
  assert.equal(result.size, Buffer.byteLength(xml));
  assert.equal(fs.readFileSync(file.path, 'utf8'), xml);
  await assert.rejects(attachments.readImage(file.path), /已变化/);
});

test('history preview and reference use only the verified SVG revision, preserving UTF-16 and access checks', async t => {
  const runtime = require('../main/conversation/artifact-runtime');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-vector-history-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bytes = Buffer.from('\uFEFF' + xml, 'utf16le');
  const target = path.join(root, 'bird.SVG'), other = path.join(root, 'outside.txt');
  fs.writeFileSync(target, bytes);
  fs.writeFileSync(other, 'irrelevant');
  let trusted = true;
  const view = { cwd: root, historyArtifacts: {
    authorize() {},
    findImage: artifactId => ({ artifactId, path: artifactId === 'bird' ? target : other }),
    prepare: () => true, verify: () => trusted,
  } };
  const run = (id, action) => runtime.action(view, 'history', id, action, {});
  t.mock.method(require('../main/svg-preview.cjs'), 'renderSvg', async (data, limit) => {
    assert.deepEqual(data, bytes);
    if (limit === 960) trusted = false;
    return { mimeType: 'image/png', data: 'iVBORw0KGgo=' };
  });
  assert.equal((await run('bird', 'image-full')).mimeType, 'image/png');
  const original = await run('bird', 'svg-source');
  assert.deepEqual(Buffer.from(original.data, 'base64'), bytes);
  assert.equal(original.mimeType, 'image/svg+xml');
  assert.equal((await run('other', 'svg-source')).ok, false);
  await assert.rejects(run('bird', 'image'), /已改变/);
  assert.equal((await run('bird', 'svg-source')).ok, false);
});

test('invalid vector bytes never reach the image viewer', async t => {
  const bytes = Buffer.from('image bytes');
  const [file] = await stage(t, [{ name: 'diagram.svg', type: 'image/svg+xml', data: bytes }]);
  t.mock.method(require('../main/svg-preview.cjs'), 'renderSvg', async raw => {
    assert.deepEqual(raw, bytes);
    throw Error('invalid XML');
  });
  await assert.rejects(attachments.readImage(file.path), /invalid XML/);
});

test('sent SVG inputs use their authorized image reference and never embed SVG source', async () => {
  const context = { window: {} };
  for (const source of ['core/input-attachment-types.js', 'components/panels/conversation-attachments.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', source), 'utf8'), context);
  }
  const attachments = context.window.ConversationAttachments;
  assert.equal(context.window.SoduWorkInputAttachmentTypes.isDocument('file.svg'), false);
  for (const file of [{ name: '图解.SVG' }, { filename: 'diagram', mimeType: 'IMAGE/SVG+XML; charset=utf-8' }]) {
    const html = attachments.messageHtml([{ ...file, previewRef: 'att.svg', data: '<script>unused()</script>' }]);
    assert.match(html, /data-catt-message-image='att\.svg'/);
    assert.doesNotMatch(html, /data-catt-message-file|<script|<object|<iframe|<embed|unused/);
    assert.doesNotMatch(attachments.messageHtml([file]), /<button/);
    assert.doesNotMatch(attachments.messageHtml([{ ...file, previewRef: 'att.svg', kind: 'dir' }]), /<button/);
  }
  const calls = [];
  for (const type of ['image/png', 'image/svg+xml']) {
    const image = { hidden: true }, node = { isConnected: true, dataset: {}, classList: { add() {} },
      getAttribute: () => 'att.svg', querySelector: () => image };
    attachments.hydrateMessageImages({ querySelectorAll: () => [node] }, {
      ref: type, api: { attachmentImage(...args) {
        calls.push(args); return { ok: true, mimeType: type, data: 'dGVzdA==' };
      } },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.at(-1), [type, 'att.svg', 'thumbnail']);
    assert.equal(image.hidden, type !== 'image/png');
    assert.equal(image.src, type === 'image/png' ? 'data:image/png;base64,dGVzdA==' : undefined);
  }
});
