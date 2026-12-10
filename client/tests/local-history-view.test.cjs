'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { create } = require('../main/conversation/local-history-view.cjs');
function source(items, format = 'messages', pageSize = 20) {
  let reads = 0;
  return { reads: () => reads, async read(id, { after }) {
    reads++;
    return { format, items: items.slice(after, after + pageSize),
      nextCursor: after + pageSize < items.length ? after + pageSize : null };
  } };
}

test('plain cached replies become visible assistant blocks without rewriting their source', async () => {
  const items = Array.from({ length: 5 }, (_, i) => [
    { id: 'u' + i, role: 'user', text: 'Question ' + i },
    { id: 'a' + i, role: 'assistant', text: 'Saved answer ' + i, done: true },
  ]).flat();
  const original = JSON.stringify(items), f = source(items, 'messages', 3);
  const view = await create({ row: { id: 'cached' }, read: f.read });
  const answers = view.snapshot().messages.filter(row => row.role === 'assistant');
  assert.deepEqual(answers.map(row => (row.blocks || []).filter(block => block.kind === 'text')
    .map(block => block.text).join('')), Array.from({ length: 5 }, (_, i) => 'Saved answer ' + i));
  assert.equal(JSON.stringify(items), original);
  await view.close();
});

test('event history projects the complete stream across pages into visible text blocks', async () => {
  const items = [
    { id: '1', streamId: 'reply', role: 'assistant', text: 'First ', delta: true },
    { id: '2', streamId: 'reply', role: 'assistant', text: 'second', delta: true },
    { id: '3', streamId: 'reply', role: 'assistant', text: 'First second final', delta: false },
  ];
  const f = source(items, 'events', 1), view = await create({ row: { id: 'runner' }, read: f.read });
  assert.equal(view.snapshot().messages.length, 1);
  assert.equal(view.snapshot().messages[0].blocks?.[0].text, 'First second final');
  await view.close();
});
test('late delta of an evicted stream never becomes a duplicate partial message', async () => {
  const items = Array.from({ length: 130 }, (_, i) => ({ id: String(i), streamId: 's' + i,
    role: 'assistant', text: 'prefix-' + i, delta: false }));
  items.push({ id: '131', streamId: 's0', role: 'assistant', text: '-tail', delta: true });
  const f = source(items, 'events');
  const view = await create({ row: { id: 'native' }, read: f.read });
  assert.equal(view.snapshot().history.totalMessages, 130);
  assert.equal(view.snapshot().messages.length, 100);
  assert.equal(view.snapshot().messages.some(row => row.id === 's0'), false);
  await view.loadHistory({ messageLimit: 150 });
  assert.equal(view.snapshot().messages[0].text, 'prefix-0-tail');
  assert.equal(view.snapshot().history.totalMessages, 130);
  assert.equal(view.snapshot().history.truncated, false);
  await view.close();
});
test('expanded windows use indexed pages rather than rescanning all prior messages', async () => {
  const items = Array.from({ length: 10000 }, (_, i) => ({ id: String(i), role: 'user', text: 'message-' + i }));
  const f = source(items, 'messages', 200), view = await create({ row: { id: 'large' }, read: f.read });
  assert.equal(f.reads(), 50);
  assert.equal(view.snapshot().messages[0].text, 'message-9900');
  await view.loadHistory({ messageLimit: 200 });
  assert.equal(f.reads(), 51);
  assert.equal(view.snapshot().messages[0].text, 'message-9800');
  await Promise.all([view.loadHistory({ messageLimit: 400 }), view.loadHistory({ messageLimit: 600 })]);
  assert.equal(view.snapshot().messages.length, 600);
  assert.equal(view.snapshot().history.messageStart, 9400);
  assert.equal(f.reads(), 56);
  const before = view.snapshot();
  const page = await view.loadHistory({ messageLimit: 80, messageEnd: 80 });
  assert.equal(page.history.messageStart, 0);
  assert.equal(page.history.messageEnd, 80);
  assert.equal(page.messages[0].text, 'message-0');
  assert.equal(page.messages.at(-1).text, 'message-79');
  assert.equal(f.reads(), 57);
  assert.equal(view.snapshot(), before, 'Reading an older page preserves the current composer snapshot');
  await view.close();
});

test('a partial archived turn keeps its own saved send time in the first window', async () => {
  const summary = require('../components/panels/chat-turn-summary');
  const items = [{ role: 'user', sentAt: 1000, submissionId: 'original', plugins: [{ pluginId: 'local:skill-studio' }] }, ...Array.from({ length: 120 }, () => ({
    role: 'assistant', text: 'Progress', completedAt: 3000 })), { role: 'user' },
    { role: 'assistant', text: 'Another turn', completedAt: 7000 }];
  const view = await create({ row: { id: 'clock' }, read: source(items).read });
  const snap = view.snapshot(), last = snap.messages.length - 1;
  assert.equal(snap.messages[0].role, 'assistant');
  assert.equal(snap.history.leadingUserMessageIndex, 0);
  assert.equal(snap.history.leadingUserSubmissionId, 'original');
  assert.equal(snap.history.leadingInstallOnly, true);
  assert.deepEqual(summary.project(snap, new Set([last - 2, last])).map(turn => turn.elapsedMs), [2000, null]);
  await view.close();
});
test('an indexed page beginning inside a turn carries its submission without reading prior pages', async () => {
  const view = await create({ row: { id: 'indexed' }, read() { throw Error('unexpected prior-page read'); },
    readWindow: async () => ({ start: 130, end: 131, total: 131, userIndex: 0, userSubmissionId: 'original', userInstallOnly: true,
      items: [{ role: 'assistant', text: 'Delivered' }] }) });
  assert.equal(view.snapshot().history.leadingUserSubmissionId, 'original');
  assert.equal(view.snapshot().history.leadingInstallOnly, true);
  await view.close();
});

for (const kind of ['events', 'indexed', 'requirement']) {
  test(kind + ' history recognizes only openable user inputs from its displayed pages', async () => {
    const { previewRef } = require('../main/pi-session/attachment-contract');
    const image = name => ({ name, previewRef: previewRef('/staged/' + name) });
    const earlier = image('early.png'), recent = image('recent.jpg'), assistant = image('reply.gif');
    const document = image('input.PDF'), folder = { ...image('folder'), kind: 'dir' }, unseen = image('unseen.webp');
    const items = Array.from({ length: 210 }, (_, i) => ({ id: String(i), role: 'assistant', text: 'Answer' }));
    items[0] = { role: 'user', attachments: [unseen] };
    items[83] = { role: 'user', attachments: [earlier, document, folder] };
    items[84].attachments = [assistant];
    items[209] = { role: 'user', attachments: [recent] };
    const readWindow = async (limit, end = items.length) => {
      const start = Math.max(0, end - limit);
      return { items: items.slice(start, end), start, end, total: items.length, pageRevision: 'generation' };
    };
    const view = await create({ row: { id: 'fixture' }, read: source(items, 'events').read,
      historyPreview: true, requirementPreview: kind === 'requirement', readWindow: kind === 'events' ? undefined : readWindow });
    assert.equal(view.hasPresentedInputAttachment(recent.previewRef), true);
    assert.equal(view.hasPresentedInputAttachment(earlier.previewRef), false, 'scanning a journal does not present its first pages');
    const page = await view.loadHistory({ messageEnd: 100, messageLimit: 80 });
    assert.equal(page.history.pageRevision, undefined, 'a new handle must request the page to authorize its images');
    assert.equal(view.snapshot().messages.some(m => m.attachments?.includes(earlier)), false);
    assert.equal(view.hasPresentedInputAttachment(earlier.previewRef), true);
    assert.equal(view.hasPresentedInputAttachment(document.previewRef), true);
    for (const file of [unseen, assistant, folder]) assert.equal(view.hasPresentedInputAttachment(file.previewRef), false);
    await view.close();
    assert.equal(view.hasPresentedInputAttachment(recent.previewRef), false);
    assert.equal(view.hasPresentedInputAttachment(earlier.previewRef), false);
  });
}

test('only an authorized local projection creates an attachment reference for a legacy input path', async () => {
  const { previewRef } = require('../main/pi-session/attachment-contract');
  const input = { name: 'report.docx', path: 'inputs/report.docx' };
  const token = previewRef(input.path);
  for (const deriveInputRefs of [false, true]) {
    const view = await create({ row: { id: 'legacy' }, deriveInputRefs, historyPreview: true,
      read: source([{ role: 'user', attachments: [input] }]).read });
    assert.equal(view.snapshot().messages[0].attachments[0].previewRef, deriveInputRefs ? token : undefined);
    assert.equal(view.hasPresentedInputAttachment(token), deriveInputRefs);
    assert.equal(input.previewRef, undefined, 'viewing history must not modify its source');
    await view.close();
  }
});
test('byte-bound eviction never resurrects a message without its original delta prefix', async () => {
  const items = Array.from({ length: 110 }, (_, i) => ({ id: String(i), streamId: 's' + i,
    role: 'assistant', text: 'x'.repeat(100000), delta: false }));
  items.push({ id: '111', streamId: 's0', role: 'assistant', text: 'late-tail', delta: true });
  const f = source(items, 'events'), view = await create({ row: { id: 'large-bytes' }, read: f.read });
  await view.loadHistory({ messageLimit: 200 });
  const snapshot = view.snapshot();
  assert.equal(snapshot.messages.some(row => row.text === 'late-tail'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot.messages)) < 8 * 1024 * 1024);
  assert.equal(snapshot.history.messageIndices.length, snapshot.messages.length);
  assert.equal(snapshot.history.totalMessages, 110);
  await view.close();
});
test('oversized event streams stay browsable across pages and preserve continuation eligibility', async () => {
  const text = 'Full answer ' + '画'.repeat(800000);
  const items = [{ role: 'user', id: 'q', text: 'Draw' },
    { role: 'assistant', streamId: 'answer', text, delta: true, stopReason: 'length', sourceAgent: { agentId: 'pi' } },
    { role: 'assistant', streamId: 'answer', text: 'extra delta', delta: true },
    { role: 'user', id: 'next', text: 'Continue' }];
  const f = source(items, 'events', 1);
  const view = await create({ row: { id: 'large', historyContentState: 'available' }, read: f.read,
    historyPreview: true, allowContinuation: true });
  const snapshot = view.snapshot();
  assert.equal(snapshot.execution.canContinueOnDevice, true);
  assert.deepEqual(snapshot.history.messageIndices, [0, 1, 2]);
  assert.equal(snapshot.messages[1].id, 'answer');
  assert.match(snapshot.messages[1].blocks[0].text, /^Full answer/);
  assert.equal(snapshot.messages[1].historyDisplayTruncated, true);
  assert.equal(snapshot.messages[1].sourceAgent.agentId, 'pi');
  assert.equal(snapshot.messages[1].stopReason, 'length');
  assert.ok(snapshot.history.pageBytes < 100000);
  assert.deepEqual((await view.loadHistory({ messageEnd: 2 })).messages[1], snapshot.messages[1]);
  assert.equal(items[1].text, text);
  assert.equal(snapshot.messages[2].text, 'Continue');
  await view.close();
});

test('a large grouped tool result preserves the answer and tool identity in indexed history', async () => {
  const tool = { id: 'read-1', name: 'read', after: 1, state: 'done',
    result: 'image'.repeat(500000), args: { path: 'drawing.png' } };
  const items = [{ role: 'user', text: 'Convert' },
    { role: 'assistant', text: 'Ready', historyTools: [tool, { id: 'check', state: 'done', result: 'ok' }] }];
  const view = await create({ row: { id: 'indexed', deviceHistory: true },
    readWindow: async () => ({ start: 0, end: 2, total: 2, items }) });
  const snap = view.snapshot();
  assert.equal(snap.messages[1].blocks[0].text, 'Ready');
  assert.deepEqual(snap.tools.map(t => [t.id, t.after, t.detailsDeferred]), [['read-1', 1, undefined], ['check', 1, undefined]]);
  assert.ok(snap.history.pageBytes < 4096);
  assert.ok(snap.tools[0].result.length > 0 && snap.tools[0].result.length < 200);
  assert.equal(snap.tools[1].result, 'ok');
  assert.equal(tool.result.length, 2500000);
  await view.close();
});

test('a complete native window preserves its structured text, attachment and terminal excerpt together', async () => {
  const text = 'x'.repeat(4095) + '😀' + '画'.repeat(800000) + '😀' + 'y'.repeat(4095);
  const attachment = { name: 'notes.txt', previewRef: 'existing' };
  const block = { kind: 'text', index: 7, text };
  const tool = { id: 'receipt', callId: 'command', state: 'done', result: 'x'.repeat(3 * 1024 * 1024) + ' terminal result' };
  const item = { role: 'assistant', id: 'native-answer', text, blocks: [block], attachments: [attachment], historyTools: [tool] };
  for (const importedHistory of [false, true]) {
    const view = await create({ row: { id: 'chat', deviceHistory: true, historyContentState: 'available', importedHistory },
      historyPreview: true, readWindow: async () => ({ start: 0, end: 1, total: 1, items: [item] }) });
    const { messages: [message], tools: [receipt], history } = view.snapshot();
    assert.equal(message.id, item.id);
    assert.equal(message.historyDisplayTruncated, true);
    assert.ok(message.text.startsWith('xxx') && message.text.endsWith('yyy') && message.text.isWellFormed());
    assert.deepEqual(message.attachments, [attachment]);
    assert.equal(receipt.callId, 'command');
    assert.equal(receipt.state, 'done');
    assert.ok(history.pageBytes < 100000);
    if (importedHistory) {
      assert.doesNotMatch(receipt.result, /terminal result/);
    } else {
      assert.deepEqual(message.blocks, [{ ...block, text: message.text }]);
      assert.equal(receipt.historyDetailsTruncated, true);
      assert.match(receipt.result, /terminal result$/);
    }
    await view.close();
  }
  assert.equal(item.blocks[0].text, text);
  assert.equal(tool.result.length, 3 * 1024 * 1024 + ' terminal result'.length);
});

test('native history retains only public plugin badges beside the original user attachment at every size', async () => {
  const plugin = { pluginId: 'local:skill-studio', name: 'Studio', version: '1.0',
    scopeLabel: 'Local', privateContext: 'secret', grants: ['write'] };
  const expected = { pluginId: plugin.pluginId, name: plugin.name, version: plugin.version, scopeLabel: plugin.scopeLabel };
  const attachment = { name: 'instructions.txt', previewRef: 'existing' };
  const text = 'x'.repeat(4095) + '😀' + '画'.repeat(800000) + '😀' + 'y'.repeat(4095);
  const originals = [
    { role: 'user', id: 'short', text: 'Draft', attachments: [attachment], plugins: [plugin] },
    { role: 'user', id: 'long', text, submissionId: 'dispatch', attachments: [attachment], plugins: [plugin] },
    { role: 'assistant', id: 'answer', text: 'Done', plugins: [plugin] },
  ];
  const view = await create({ row: { id: 'local', deviceHistory: true, historyContentState: 'available' },
    historyPreview: true, allowContinuation: true,
    readWindow: async () => ({ start: 0, end: 3, total: 3, items: originals }) });
  const snap = view.snapshot();
  assert.equal(snap.execution.canContinueOnDevice, true);
  assert.deepEqual(snap.messages.map(item => item.id), originals.map(item => item.id));
  for (const item of snap.messages.slice(0, 2)) {
    assert.deepEqual(item.plugins, [expected]);
    assert.deepEqual(item.attachments, [attachment]);
  }
  assert.equal(snap.messages[1].historyDisplayTruncated, true);
  assert.equal(snap.messages[1].submissionId, 'dispatch');
  assert.ok(snap.messages[1].text.startsWith('xxx') && snap.messages[1].text.endsWith('yyy') && snap.messages[1].text.isWellFormed());
  assert.ok(snap.history.pageBytes < 100000);
  assert.equal(snap.messages[2].plugins, undefined);
  assert.equal(originals[1].text, text);
  assert.deepEqual(originals[1].plugins, [plugin]);
  await view.close();
});

test('an oversized requirement message stays attached to its paged tool receipt', () => {
  const { window } = require('../main/conversation/requirement-history-preview.cjs');
  const icon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZioAAAAASUVORK5CYII=';
  const body = { snapshot: { messages: [{ role: 'user', id: 'ask', submissionId: 'dispatch',
    text: 'Q'.repeat(3 * 1024 * 1024), attachments: [{ name: 'guide.txt', size: 42 }],
    plugins: [{ pluginId: 'local:app-developer', name: 'Builder', icon, privateContext: 'internal' }] }],
    tools: [{ id: 'receipt', state: 'done', after: 0 }] } };
  const page = window(body, 80);
  assert.equal(page.items[0].historyDisplayTruncated, true);
  assert.equal(page.items[0].submissionId, 'dispatch');
  assert.deepEqual(page.items[0].attachments, [{ name: 'guide.txt', size: 42 }]);
  assert.deepEqual(page.items[0].plugins, [{ pluginId: 'local:app-developer', name: 'Builder', version: '', scopeLabel: '', icon }]);
  assert.equal(page.items[0].historyTools[0].id, 'receipt');
  assert.ok(page.bytes < 100000);
  assert.equal(body.snapshot.messages[0].text.length, 3 * 1024 * 1024);
});

test('the byte limit includes the serialized array separators of a full answer window', async () => {
  const items = Array.from({ length: 2000 }, (_, i) => ({ id: String(8000 + i), role: 'assistant',
    text: 'answer-' + (8000 + i) + ' ' + 'x'.repeat(2048) }));
  const f = source(items, 'messages', 200), view = await create({ row: { id: 'boundary' }, read: f.read });
  await view.loadHistory({ messageLimit: 2000 });
  const snapshot = view.snapshot();
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot.messages)) <= 8 * 1024 * 1024);
  assert.equal(snapshot.messages.at(-1).blocks[0].text, items.at(-1).text);
  assert.equal(snapshot.history.totalMessages, items.length);
  await view.close();
});
