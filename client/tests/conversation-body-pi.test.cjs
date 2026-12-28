'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { archivedPiChat } = require('./fixture/archived-pi-chat.cjs');
const { withTranscript } = require('../main/conversation/conversation-body.cjs');
const { conversationTranscriptEntries, conversationTranscriptMessages } = require('../main/conversation/conversation-transcript.cjs');
const { publicSnapshot } = require('../main/conversation/device-history-native.cjs');
const stream = require('../main/pi-session/event-stream');
const { seed } = require('../main/pi-session/history-seed');

test('automatic archive details can only open an authorized local view, never a native runtime', async t => {
  const { f, id, admissions, close } = await archivedPiChat(t);
  const request = extra => f.handlers.get('pi-session-open')(f.event,
    { chatId: id, historyIntent: 'view', previewOnly: true, ...extra });
  const view = await request();
  assert.equal(view.ok, true, view.reason);
  assert.equal(view.localReplica, true);
  assert.equal(view.snapshot.execution.readOnly, true);
  assert.ok(view.snapshot.tools.length);
  await close(view.ref);
  for (const options of [{ chatId: 'not-local' }, { historyIntent: 'continue' }, { restoreRef: 'live' }])
    assert.equal((await request(options)).ok, false);
  assert.equal(f.engine.open.mock.callCount(), 0);
  assert.deepEqual(admissions, []);
  assert.deepEqual(f.turns, []);
});

for (const mode of [null, 'readonly', 'full']) test('account-protected Pi history loads tools without granting access: ' + (mode || 'legacy'), async t => {
  const { f, id, row, original, admissions, close, openView } = await archivedPiChat(t);
  const attachment = { name: 'report.txt', path: path.join(row.cwd, '.soduwork-inputs', 'report.txt'), size: 4 };
  fs.mkdirSync(path.dirname(attachment.path));
  fs.writeFileSync(attachment.path, 'test');
  original.appendMessage({ role: 'user', timestamp: Date.now(),
    content: require('../main/pi-session/attachment-contract').augment('Review the report.', [attachment]) });
  original.appendMessage({ role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: 'Reviewed.' }] });
  if (mode) original.appendCustomEntry('soduwork.access.policy', require('../main/access-control/policy').create(mode, row.cwd));
  await f.installed.deviceHistory.register([{ ...row, title: '自动化 · 示例', live: false, state: 'completed' }]);
  require('../main/conversation/session-memory').protectHistory(f.app, id, await f.identity(), { ids: [], prompt: 'Synthetic context' });
  const first = await f.handlers.get('pi-session-read-local')(f.event, id);
  assert.equal(first.ok, true, first.reason);
  assert.equal(first.snapshot.tools.length, 0);
  assert.equal(first.snapshot.hasDeviceDetails, true);
  const details = () => f.handlers.get('pi-session-open')(f.event, { chatId: id, historyIntent: 'view', previewOnly: true });
  const view = await details();
  assert.equal(view.ok, true, view.reason);
  assert.equal(view.localReplica, true);
  const { execution, tools, accessPolicy } = view.snapshot;
  assert.equal(tools.length, 1);
  assert.equal(view.snapshot.messages.at(-2).attachments[0].name, 'report.txt');
  assert.equal(view.snapshot.messages.at(-2).attachments[0].previewRef,
    require('../main/pi-session/attachment-contract').previewRef(attachment.path));
  assert.equal(view.snapshot.messages.at(-2).attachments[0].path, undefined);
  assert.equal(execution.readOnly, true);
  assert.equal(execution.ownerHistoryPreview, true);
  assert.equal(execution.canContinueOnDevice, true);
  assert.equal(execution.legacyAccess, mode ? undefined : true);
  assert.equal(execution.continuationAccess?.mode, mode || undefined);
  assert.equal(accessPolicy, undefined);
  assert.equal(f.engine.open.mock.callCount(), 0);
  const native = await openView();
  assert.equal(native.ok, true, native.reason);
  assert.equal(native.sessionId, id);
  assert.equal(f.engine.open.mock.callCount(), 1);
  assert.deepEqual(admissions, []);
  assert.deepEqual(f.turns, []);
  await close(view.ref);
  await close(native.ref);
  f.switchAccount();
  await f.identity();
  const other = await details();
  assert.equal(other.snapshot?.execution?.ownerHistoryPreview, undefined);
  assert.equal(other.snapshot?.execution?.continuationAccess, undefined);
  if (other.ref) await close(other.ref);
});

test('personal Pi previews verify a remounted scratch policy without changing the binding or opening the runtime',
  { skip: process.platform !== 'darwin' }, async t => {
    const { f, id, row, file, close } = await archivedPiChat(t);
    const workspaces = require('../main/pi-session/resume-cwd');
    const rules = require('../main/access-control/policy');
    const workRoot = path.join(fs.realpathSync.native(f.root), 'SoduWork');
    const scratchRef = 'chat-personal-abcd', cwd = path.join(workRoot, 'temp', scratchRef);
    fs.mkdirSync(path.dirname(cwd), { recursive: true });
    fs.renameSync(row.cwd, cwd);
    fs.writeFileSync(path.join(f.root, 'chat-config.json'), JSON.stringify({ workDir: workRoot }));
    const entries = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    entries[0].cwd = cwd;
    const saveMode = mode => {
      entries.push({ type: 'custom', customType: 'soduwork.access.policy', id: 'p' + entries.length,
        parentId: entries.at(-1).id, data: rules.create(mode, cwd) });
      fs.writeFileSync(file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
    };
    saveMode('standard');
    await f.installed.deviceHistory.register([{ ...row, cwd }]);
    const binding = workspaces.write(f.app, id, { ...workspaces.capture(cwd), scratchRef }, null);
    const dir = path.join(f.root, 'conversation-workspaces'), record = path.join(dir, fs.readdirSync(dir)[0]);
    const [dev, ino, birth] = binding.identity.split(':').map(BigInt);
    const preview = async inode => {
      const prior = { ...binding, identity: [dev + 1n, inode, birth].join(':') };
      fs.writeFileSync(record, JSON.stringify(prior));
      const view = await f.handlers.get('pi-session-open')(f.event, { chatId: id, historyIntent: 'view', previewOnly: true });
      assert.equal(view.ok, true, view.reason);
      assert.equal(view.snapshot.execution.readOnly, true);
      assert.equal(view.snapshot.execution.ownerHistoryPreview, undefined);
      assert.equal(view.snapshot.accessPolicy, undefined);
      assert.deepEqual(workspaces.read(f.app, id), prior);
      await close(view.ref);
      return view.snapshot.execution.continuationAccess;
    };
    assert.deepEqual(await preview(ino), { adapterId: 'pi', mode: 'standard' });
    saveMode('full');
    assert.deepEqual(await preview(ino), { adapterId: 'pi', mode: 'full' });
    assert.equal(await preview(ino + 1n), undefined);
    assert.equal(f.engine.open.mock.callCount(), 0);
    assert.deepEqual(f.turns, []);
  });

test('viewing an old automation whose folder moved keeps the transcript open until explicit relocation', async t => {
  const { f, id, row, file, archiveBytes, openView, close } = await archivedPiChat(t);
  const workspaces = require('../main/pi-session/resume-cwd');
  const original = workspaces.write(f.app, id, workspaces.capture(row.cwd), null);
  // Older automations with private memory bindings still take the account-owned native resume path.
  await f.installed.deviceHistory.register([{ ...row, title: '自动化 · 汇总样例 · 2026-11-24 14:37' }]);
  require('../main/conversation/session-memory').bind(f.app, id, await f.identity(), ['private-memory']);
  const moved = path.join(f.root, 'another-parent', 'project');
  fs.mkdirSync(path.dirname(moved));
  fs.renameSync(row.cwd, moved);
  let selection = false;
  const picker = t.mock.method(workspaces, 'pick', async () => selection);
  const view = await openView();
  assert.equal(picker.mock.callCount(), 0);
  assert.equal(view.ok, true, view.reason);
  assert.equal(view.sessionId, id);
  assert.equal(view.snapshot.execution.readOnly, true);
  assert.equal(view.snapshot.execution.canContinueOnDevice, false);
  assert.equal(view.snapshot.historyRecovery.reasonCode, 'WORKSPACE_RELOCATION_REQUIRED');
  assert.match(JSON.stringify(view.snapshot.messages), /The delivery is ready/);
  assert.equal(f.engine.open.mock.callCount(), 0);
  assert.deepEqual(workspaces.read(f.app, id), original);

  const locate = () => f.openInstalled({ chatId: id, relocateWorkspace: true });
  assert.equal((await locate()).code, 'WORKSPACE_RELOCATION_CANCELLED');
  assert.equal(picker.mock.callCount(), 1);
  assert.deepEqual(f.bridge.get(view.ref).snapshot().messages, view.snapshot.messages);
  assert.deepEqual(workspaces.read(f.app, id), original);
  selection = moved;
  const resumed = await locate();
  assert.equal(resumed.ok, true, resumed.reason);
  assert.equal(picker.mock.callCount(), 2);
  assert.equal(resumed.sessionId, id);
  assert.equal(resumed.cwd, fs.realpathSync.native(moved));
  assert.deepEqual(f.turns, []);
  assert.deepEqual(fs.readFileSync(file), archiveBytes);
  await close(view.ref);
  await close(resumed.ref);
});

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
