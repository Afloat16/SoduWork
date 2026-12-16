'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { archivedPiChat } = require('./fixture/archived-pi-chat.cjs');
const { withTranscript } = require('../main/conversation/conversation-body.cjs');
const { conversationTranscriptEntries, conversationTranscriptMessages } = require('../main/conversation/conversation-transcript.cjs');
const { publicSnapshot } = require('../main/conversation/device-history-native.cjs');
const stream = require('../main/pi-session/event-stream');
const { seed } = require('../main/pi-session/history-seed');

test('IPC reports incomplete history without starting a turn or changing the saved delivery', async t => {
  const { f, id, row, file, artifact, archiveBytes, admissions, openView, continueChat, close } = await archivedPiChat(t);
  const preview = await openView();
  assert.equal(preview.ok, true, preview.reason);
  assert.equal(preview.snapshot.execution.canContinueOnDevice, true);
  const messages = [
    { role: 'user', text: 'Save the delivery.' },
    { role: 'assistant', text: 'The delivery is ready. See delivery.txt for details.' },
  ];
  const history = f.installed.deviceHistory;
  await history.capture({ sessionId: id, cwd: row.cwd, historyRow: () => row, snapshot: () => ({ messages }) }, await f.identity());
  const blocked = await continueChat();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'HISTORY_INCOMPLETE');
  assert.equal(blocked.reason, '本机执行记录尚不完整。请稍后重新打开会话再试。');
  assert.deepEqual(await history.store.conversationTranscript(id), messages);
  assert.deepEqual(admissions, []);
  assert.deepEqual(f.turns, []);
  assert.deepEqual(fs.readFileSync(file), archiveBytes);
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'Delivered exactly once.\n');
  await close(preview.ref);
});

test('IPC requires a new preview if history changes during continuation', async t => {
  const { f, admissions, openView, continueChat, close } = await archivedPiChat(t);
  const preview = await openView();
  assert.equal(preview.ok, true);
  t.mock.method(f.installed.deviceHistory, 'prepareContinuation', async () => {
    throw Object.assign(Error('The native archive changed'), { code: 'HISTORY_CONCURRENT_UPDATE' });
  });
  const blocked = await continueChat();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'HISTORY_CONCURRENT_UPDATE');
  assert.equal(blocked.reason, '会话已变化，请重新打开');
  assert.deepEqual(admissions, []);
  await close(preview.ref);
});

function piHistory(lastMessage = { role: 'user', content: 'Next request' }) {
  const messages = [
    { role: 'user', content: 'Exact input' },
    { role: 'assistant', stopReason: 'stop', content: [
      { type: 'text', text: '\n  First line' },
      { type: 'thinking', thinking: 'Internal reasoning' },
      { type: 'text', text: '\n\tSecond  line  ' },
    ] },
    lastMessage,
  ];
  const entries = messages.map((message, i) => ({ type: 'message', id: 'native-' + i, message }));
  const acc = stream.create();
  seed(acc, { state: {}, sessionManager: { getEntries: () => entries } }, { completeHistory: true, nativeAgentId: 'pi' });
  const data = { snapshot: publicSnapshot(acc.state), coverage: { complete: true, sources: [{ id: 'one', adapterId: 'pi' }] } };
  return { data, dialogue: conversationTranscriptMessages(acc.snapshot().messages) };
}

test('the public Pi projection of multiple assistant blocks matches without changing the native history', () => {
  const { data, dialogue } = piHistory();
  const native = data.snapshot.messages[1];
  assert.deepEqual(native.sourceAgent, { agentId: 'pi' });
  assert.deepEqual(native.blocks.map(block => block.kind), ['text', 'thinking', 'text']);
  assert.equal(native.text, '\n  First line\n\n\tSecond  line  ');
  assert.equal(dialogue[1].text, 'First line\nSecond  line  ');
  const before = structuredClone(data);
  assert.equal(withTranscript(data, dialogue), data);
  assert.deepEqual(data, before);
});

test('user whitespace and edits to visible assistant text still invalidate the Pi comparison', () => {
  const { data, dialogue } = piHistory();
  for (const [position, text] of [
    [0, ' Exact input'], [0, 'Exact input '],
    [1, 'Different line\nSecond  line  '],
    [1, 'First line\nSecond line  '],
    [1, 'First line\nSecond  line'],
  ]) {
    const edited = dialogue.map((message, i) => i === position ? { ...message, text } : message);
    assert.equal(withTranscript(data, edited).coverage.complete, false, JSON.stringify(text));
  }
});

test('Runner assistant text cannot use the Pi presentation rules to satisfy native coverage', () => {
  const { data, dialogue } = piHistory();
  data.snapshot.messages[1].sourceAgent = { agentId: 'codex' };
  assert.equal(withTranscript(data, dialogue).coverage.complete, false);
  data.coverage.sources[0].adapterId = 'codex';
  assert.equal(withTranscript(data, dialogue).coverage.complete, false);
  data.snapshot.messages[1].sourceAgent = { agentId: 'pi' };
  assert.equal(withTranscript(data, dialogue).coverage.complete, false);
  data.coverage.sources.push({ id: 'earlier-pi-segment', adapterId: 'pi' });
  assert.equal(withTranscript(data, dialogue).coverage.complete, false);
});

test('matching visible Pi text never upgrades a partial native history to complete', () => {
  const { data, dialogue } = piHistory();
  data.coverage.complete = false;
  assert.equal(withTranscript(data, dialogue).coverage.complete, false);
});

test('only an explicit Pi continuation carries an empty text block into the displayed answer', () => {
  const continuation = require('../main/pi-session/output-continuation').continuationPrompt(1, 'reasoning-limit');
  const messages = [
    { role: 'user', content: 'Exact input' },
    { role: 'assistant', stopReason: 'length', content: [
      { type: 'thinking', thinking: 'Retained reasoning' }, { type: 'text', text: '' },
    ] },
    { role: 'user', content: continuation },
    { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Answer' }] },
    { role: 'user', content: 'Next request' },
  ];
  const entries = messages.map((message, i) => ({ type: 'message', id: 'native-' + i, message }));
  const acc = stream.create();
  seed(acc, { state: {}, sessionManager: { getEntries: () => entries } }, { completeHistory: true, nativeAgentId: 'pi' });
  const data = { snapshot: publicSnapshot(acc.state), coverage: { complete: true, sources: [{ id: 'one', adapterId: 'pi' }] } };
  const dialogue = conversationTranscriptMessages(acc.snapshot().messages);
  assert.equal(dialogue[1].text, '\nAnswer');
  const ranges = [];
  assert.equal(withTranscript(data, dialogue, undefined, ranges), data);
  assert.deepEqual(ranges, [[1, 3]]);
  const recaptured = conversationTranscriptEntries(data.snapshot.messages, { piDisplayRanges: ranges });
  assert.deepEqual(recaptured.map(({ role, text }) => ({ role, text })), dialogue);

  const reply = data.snapshot.messages[2];
  reply.continuation = false;
  assert.equal(withTranscript(data, dialogue).coverage.complete, false);
  reply.continuation = true;
  reply.sourceAgent = { agentId: 'pi', runId: 'separate-run' };
  assert.equal(withTranscript(data, dialogue).coverage.complete, false);
});

test('Pi display ranges preserve the native prefix and only affect old dialogue when a new turn is appended', () => {
  const { data, dialogue } = piHistory({ role: 'assistant', stopReason: 'stop', content: [
    { type: 'thinking', thinking: 'Retained reasoning' },
    { type: 'text', text: '\n  ' },
  ] });
  const piDisplayRanges = [];
  const before = structuredClone(data.snapshot.messages);
  assert.equal(dialogue.length, 2);
  assert.equal(withTranscript(data, dialogue, undefined, piDisplayRanges), data);
  assert.deepEqual(data.snapshot.messages, before);
  const next = { role: 'user', text: 'Next request' };
  const answer = { ...before[1], blocks: [{ kind: 'text', text: '\n  New text' }] };
  const entries = conversationTranscriptEntries([...data.snapshot.messages, next, answer], { piDisplayRanges });
  assert.deepEqual(entries.map(({ role, text }) => ({ role, text })), [...dialogue, next, { role: 'assistant', text: '\n  New text' }]);
  assert.deepEqual(data.snapshot.messages, before);
});

for (const shape of ['multiple blocks', 'automatic continuation', 'separate replies']) {
  test('a displayed Pi answer checkpointed after preview admits new turns across reopens: ' + shape, async t => {
    const ready = { type: 'text', text: '\n  The delivery is ready.' };
    const filename = [{ type: 'thinking', thinking: 'Check the filename.' }, { type: 'text', text: '\n\ndelivery.txt' }];
    const replies = [{ role: 'assistant', content: [ready] }];
    const unknownPublication = shape === 'multiple blocks';
    if (shape === 'multiple blocks') {
      replies[0].content.push(...filename);
      replies[0].stopReason = 'stop';
    }
    else {
      if (shape === 'automatic continuation') {
        replies[0].stopReason = 'length';
        replies.push({ role: 'user', content: require('../main/pi-session/output-continuation').continuationPrompt(1, 'length') });
      }
      replies.push({ role: 'assistant', content: filename });
    }
    const { f, id, file, row, original, archiveBytes, artifact, admissions, openView, continueChat, close } = await archivedPiChat(t, { replies, unknownPublication });
    const preview = await openView();
    assert.equal(preview.ok, true, preview.reason);
    assert.equal(preview.sessionId, id);
    assert.equal(preview.snapshot.execution.canContinueOnDevice, true);

    // A completed live handle can finish checkpointing its displayed text after the preview opens.
    const acc = stream.create();
    seed(acc, { state: {}, sessionManager: original },
      { completeHistory: true, nativeAgentId: 'pi' });
    const history = f.installed.deviceHistory;
    await history.capture({ sessionId: id, cwd: row.cwd, historyRow: () => row, snapshot: () => acc.snapshot() }, await f.identity());
    const answers = shape === 'separate replies' ? ['The delivery is ready.', 'delivery.txt'] : ['The delivery is ready.\ndelivery.txt'];
    const originalDialogue = [{ role: 'user', text: 'Save the delivery.' }, ...answers.map(text => ({ role: 'assistant', text }))];
    assert.deepEqual(await history.store.conversationTranscript(id), originalDialogue);
    assert.deepEqual(f.turns, []);

    let active = await continueChat();
    assert.equal(active.ok, true, active.reason);
    assert.equal(active.sessionId, id);
    assert.notEqual(active.ref, preview.ref);
    if (shape === 'multiple blocks') {
      await close(active.ref);
      assert.deepEqual(admissions, []);
      assert.deepEqual(fs.readFileSync(file), archiveBytes);
      active = await continueChat();
      assert.equal(active.ok, true, active.reason);
      assert.equal(active.sessionId, id);
    }
    const next = 'Review the saved delivery.';
    const handle = f.bridge.get(active.ref);
    const sent = await f.send(handle, next, f.event);
    assert.equal(sent.ok, true, sent.reason);
    assert.equal(admissions.length, 1);
    assert.deepEqual(f.turns, [{ adapter: 'pi', text: next }]);
    await history.capture(handle, await f.identity());
    assert.deepEqual(await history.store.conversationTranscript(id), [...originalDialogue,
      { role: 'user', text: next }, { role: 'assistant', text: 'Fixture reply: ' + next }]);
    await close(active.ref);
    await close(preview.ref);

    const reopened = await openView();
    assert.equal(reopened.ok, true, reopened.reason);
    assert.equal(reopened.sessionId, id);
    assert.equal(reopened.snapshot.execution.canContinueOnDevice, true);
    const messages = reopened.snapshot.messages.map(message => message.text);
    assert.equal(messages.filter(text => text === 'Save the delivery.').length, 1);
    assert.equal(messages.filter(text => text?.includes('The delivery is ready.')).length, 1);
    assert.equal(messages.filter(text => text?.includes('delivery.txt')).length, 1);
    assert.equal(messages.filter(text => text === next).length, 1);
    assert.equal(messages.filter(text => text === 'Fixture reply: ' + next).length, 1);
    assert.equal(reopened.snapshot.tools.filter(tool => tool.name === 'write' && tool.state === 'done').length, 1);
    assert.deepEqual(fs.readFileSync(file), archiveBytes);
    assert.equal(fs.readFileSync(artifact, 'utf8'), 'Delivered exactly once.\n');
    const following = await continueChat();
    assert.equal(following.ok, true, following.reason);
    assert.equal(following.sessionId, id);
    assert.deepEqual(f.turns, [{ adapter: 'pi', text: next }]);
    const followup = 'Summarize the review.';
    const followingHandle = f.bridge.get(following.ref);
    const second = await f.send(followingHandle, followup, f.event);
    assert.equal(second.ok, true, second.reason);
    await history.capture(followingHandle, await f.identity());
    await close(following.ref);
    await close(reopened.ref);

    const finalView = await openView();
    assert.equal(finalView.ok, true, finalView.reason);
    assert.equal(finalView.sessionId, id);
    assert.equal(finalView.snapshot.execution.canContinueOnDevice, true);
    const newMessages = [next, followup].flatMap(text => [
      { role: 'user', text }, { role: 'assistant', text: 'Fixture reply: ' + text },
    ]);
    assert.deepEqual(await history.store.conversationTranscript(id), [...originalDialogue, ...newMessages]);
    const finalMessages = finalView.snapshot.messages.map(({ role, text }) => ({ role, text }));
    const firstNewMessage = finalMessages.findIndex(message => message.role === 'user' && message.text === next);
    assert.notEqual(firstNewMessage, -1);
    assert.deepEqual(finalMessages.slice(firstNewMessage), newMessages);
    assert.deepEqual(f.turns, [{ adapter: 'pi', text: next }, { adapter: 'pi', text: followup }]);
    assert.equal(admissions.length, 2);
    const expectedTools = [['write', 'done']];
    if (unknownPublication) expectedTools.push(['bash', 'unknown']);
    assert.deepEqual(finalView.snapshot.tools.map(tool => [tool.name, tool.state]), expectedTools);
    assert.equal(finalView.snapshot.tools.find(tool => tool.name === 'write').result, 'Saved delivery.txt');
    if (unknownPublication) assert.equal(finalView.snapshot.tools.find(tool => tool.name === 'bash').callId, 'publish-once');
    assert.deepEqual(fs.readFileSync(file), archiveBytes);
    assert.equal(fs.readFileSync(artifact, 'utf8'), 'Delivered exactly once.\n');
    await close(finalView.ref);
  });
}
