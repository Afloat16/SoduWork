'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { cut, addReference } = require('../main/conversation/local-fork-text.cjs');
const pair = (text, answer = 'Same') => [{ role: 'user', text, submissionId: text },
  { role: 'assistant', blocks: [{ kind: 'thinking', text: 'hidden' }, { kind: 'text', text: answer }],
    done: true, stopReason: 'stop' }];
const sample = () => [...pair('First'), ...pair('Second'), ...pair('Third', 'excluded')];

test('fork history keeps absolute message owners across repeated answers, trimming and nested forks', () => {
  const { origins, page } = require('../main/conversation/local-fork-materials.cjs');
  const { choose } = require('../main/conversation/local-fork-text.cjs');
  const messages = sample();
  messages[2].attachments = [{ name: 'photo.png', path: 'private/path', previewRef: 'temporary' }];
  messages.splice(3, 0, { role: 'assistant', blocks: [{ kind: 'text', text: 'intermediate' }] });
  const parent = { turns: [['ancestor','answer']], origins: [{ id: 'older', start: 4, end: 5 }] };
  const plan = cut(messages, 4, parent.turns);
  plan.origins = origins('source', messages, plan, parent.origins);
  assert.deepEqual(plan.origins[0], parent.origins[0]);
  const row = choose(plan, { keepFrom: 2 });
  assert.equal(row.origins.length, 1);
  assert.equal(row.origins[0].start, 2);
  assert.equal(row.origins[0].end, 4);
  assert.doesNotMatch(JSON.stringify(row.origins), /private|temporary/);
  const snap = { messages, history: { messageIndices: messages.map((_, i) => i) } };
  const result = page(snap, row, 0, 1);
  assert.deepEqual(result.messages, messages.slice(2, 5));
  assert.deepEqual(result.history.messageIndices, [2, 3, 4]);
  assert.equal(result.messages[0].attachments[0].previewRef, 'temporary');
  assert.throws(() => page(snap, row, 0, 2));
  messages[2].attachments[0].name = 'changed.png';
  assert.throws(() => page(snap, row, 0, 1));
  messages[2].attachments[0].name = 'photo.png';
  messages[2].text = 'different';
  assert.throws(() => page(snap, row, 0, 1));
});

test('pure attachment turns have a neutral model reference and a verified visual owner', () => {
  const { origins, page } = require('../main/conversation/local-fork-materials.cjs');
  const messages = pair('');
  messages[0].attachments = [{ name: 'private.png', previewRef: 'not-for-model' }];
  const row = cut(messages);
  assert.deepEqual(row.turns, [['[附件]', 'Same']]);
  row.origins = origins('source', messages, row);
  const snapshot = page({ messages, history: { messageIndices: [0, 1] } }, row, 0, 1);
  assert.deepEqual(snapshot.messages, messages);
  assert.throws(() => cut(pair('')));
});

test('forking an inherited reply retains the previous local-only boundary and excluded prefix', () => {
  const { prefix, selected, choose } = require('../main/conversation/local-fork-text.cjs');
  const row = { ...cut(sample()), offset: 4, sendFrom: 1, origins: [5, 7, 9].map(end => ({ id: 'A', end })) };
  const second = prefix(row, 1);
  assert.equal(second.offset, 4);
  assert.equal(second.through, 7);
  assert.deepEqual(selected(second), [['Second', 'Same']]);
  assert.throws(() => choose(second, { sendFrom: 0 }));
  const first = prefix(row, 0);
  assert.deepEqual(selected(first), []);
  assert.throws(() => choose(first, { skipHistory: false }));
  assert.throws(() => prefix(row, 3));
});

test('verified native coverage, archive agreement and stable anchor are required', () => {
  const { select } = require('../main/conversation/local-fork-source.cjs');
  const messages = sample();
  const coverage = { complete: true, sources: [{ adapterId: 'pi', revision: 1 }] };
  const native = { snapshot: { messages }, coverage };
  const preview = select(native, messages, 3, [['earlier', 'done']], 'Same');
  assert.equal(preview.turns.length, 3);
  assert.throws(() => select(native, messages, 3, [], 'different'));
  assert.throws(() => select(native, messages.slice(0, -1)));
  coverage.sources[0].revision++;
  assert.notEqual(select(native, messages).revision, preview.revision);
  coverage.unresolvedTools = [{ id: 'active' }];
  assert.throws(() => select(native, messages));
});

test('a continued Pi bubble uses its verified terminal fragment without including a later turn', () => {
  const { select } = require('../main/conversation/local-fork-source.cjs');
  const stream = require('../main/pi-session/event-stream').create();
  const part = (text, continuation, stopReason) => ({ role: 'assistant', done: true, scope: 'normal',
    continuation, stopReason, sourceAgent: { agentId: 'pi' }, blocks: [{ kind: 'text', text, index: 0, done: true }] });
  const messages = [{ role: 'user', done: true, text: 'first', blocks: [] },
    part('start', false, 'length'), part('middle', true, 'length'), part('end', true, 'stop')];
  stream.state.messages.push(...messages);
  const visible = stream.uiSnapshot({ messageLimit: 80 });
  assert.equal(visible.messages.length, 2);
  const through = visible.history.messageIndices.at(-1);
  const anchor = visible.messages.at(-1).blocks.map(block => block.text).join('\n');
  messages.push(...pair('later'));
  const native = { snapshot: { messages }, coverage: { complete: true, sources: [{ adapterId: 'pi' }] } };
  const selected = select(native, messages, through, [], anchor);
  assert.equal(selected.through, 3);
  assert.deepEqual(selected.turns, [['first', 'start\nmiddle\nend']]);
  assert.throws(() => select(native, messages, through, [], 'start'));
  messages[3].stopReason = 'aborted';
  assert.throws(() => select(native, messages, through, [], anchor));
  messages[3].stopReason = 'stop';
  messages[3].continuation = false;
  assert.throws(() => select(native, messages, through, [], anchor));
});

test('live forks preserve the effective v2 provider, without pinning legacy display labels', async t => {
  const fs = require('node:fs'), path = require('node:path');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fork-provider-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, actor = { owner: 'fixture', identity: { hub: 'https://test.invalid', clientId: 'fixture' } };
  const row = { adapterId: 'pi', id: 'A', cwd: path.join(root, 'temp', 'A') };
  const messages = pair('first');
  const access = require('../main/conversation/history-access');
  const source = require('../main/conversation/local-fork-source.cjs');
  const file = path.join(root, 'session-memory-bindings', require('../main/conversation/local-fork-store.cjs').digest(row.id) + '.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ owner: actor.owner, hub: actor.identity.hub, ids: [] }));
  t.mock.method(access, 'assertCurrent', () => {});
  t.mock.method(access, 'assertReadable', () => {});
  t.mock.method(access, 'usesDeviceChatContext', () => true);
  t.mock.method(require('../main/conversation/device-local-continuation.cjs'), 'nativeAccessPolicy', async () => null);
  t.mock.method(require('../main/conversation/device-history-native.cjs'), 'read', async () => ({
    snapshot: { messages }, coverage: { complete: true, sources: [{ adapterId: 'pi' }] },
  }));
  const history = { store: { get: async () => row, conversationTranscript: async () => messages } };
  for (const [name, providerId, quotaVersion] of [['shared', '', 2], ['', '', 2], ['shared', 'explicit', 2], ['shared', '', 1]]) {
    const choice = require('../main/conversation/model-selection').create({ name, providerId,
      model: { id: 'shared', quotaVersion, quotaProvider: 'provider-B', quotaScope: 'platform' } });
    const session = { findBySessionId: () => ({ adapterId: 'pi', usageIdentity: { ...actor.identity, accountScope: actor.owner },
      snapshot: () => ({ modelSelection: choice.view() }) }) };
    const fork = await source.read({ id: row.id, workRoot: () => root, app, session, history, actor, inherited: [] });
    assert.equal(fork.preferences.name, choice.captureTurn().modelName);
    assert.equal(fork.preferences.providerId || '', choice.captureTurn().modelProviderId);
  }
});

test('passive history isolates the selected turn and closes when its authorization changes', async () => {
  const { open, origins } = require('../main/conversation/local-fork-materials.cjs');
  const messages = sample();
  const row = cut(messages, 3);
  row.origins = origins('A', messages, row);
  const page = { history: { messageIndices: [0, 1, 2, 3, 4, 5] }, messages,
    tools: [{ after: 1, name: 'write' }, { after: 5, name: 'future' }] };
  let closed = 0, checks = 0;
  const history = { async open(id, options, follow) {
    assert.equal(id, 'A');
    assert.deepEqual(options, { historyPreview: true, allowContinuation: false });
    assert.equal(follow, false);
    return { historyPreview: true, readOnly: true, sessionId: id,
      async loadHistory({ messageEnd }) { assert.equal(messageEnd, 4); return page; },
      close() { closed++; } };
  } };
  const result = await open(row, 2, history, async () => {}, () => 'temporary');
  assert.deepEqual(result.snapshot.messages, messages.slice(0, 4));
  assert.deepEqual(result.snapshot.tools, [page.tools[0]]);
  assert.equal(closed, 0);
  await assert.rejects(open(row, 2, history, async () => { if (++checks === 2) throw Error('revoked'); },
    () => assert.fail('no view may attach after revocation')), /revoked/);
  assert.equal(closed, 1);
  await assert.rejects(open(row, 3, history, () => {}, () => 'invalid'));
});

test('reply position is inclusive even when multiple answers have identical text', () => {
  const messages = sample(), before = structuredClone(messages);
  const out = cut(messages, 3);
  assert.deepEqual(out.turns, [['First', 'Same'], ['Second', 'Same']]);
  assert.deepEqual(messages, before);
  assert.equal(cut(messages).turns.length, 3);
  for (const i of [0, 2, -1, 11, 1.5, '3']) assert.throws(() => cut(messages, i));
});

test('unsettled, failed and partial responses cannot be accepted as complete', () => {
  for (const change of [{done:false}, {stopReason:'aborted'}, {stopReason:'length'}, {errorMessage:'stopped'}, {stopReason:undefined}]) {
    const messages = sample();
    Object.assign(messages.at(-1), change);
    assert.throws(() => cut(messages));
    assert.equal(cut(messages, 3).turns.length, 2);
  }
  assert.throws(() => cut([...sample(), {role:'user',text:'waiting'}]));
  assert.equal(cut([...pair('x'),...pair('y','z'.repeat(30000))]).turns.length, 2);
});

test('history keeps the first and last turns beyond all previous fork thresholds', () => {
  const { choose, selected } = require('../main/conversation/local-fork-text.cjs');
  const messages = Array.from({ length: 1002 }, (_, n) => pair('step ' + n, '汉😀'.repeat(620))).flat();
  const plan = cut(messages);
  assert.equal(plan.offset, 0);
  assert.equal(plan.turns.length, 1002);
  assert.equal(plan.sendFrom, 0);
  assert.equal(selected(choose(plan, {}))[0][0], 'step 0');
  assert.equal(selected(plan).at(-1)[0], 'step 1001');
  assert.throws(() => choose(plan, { keepFrom: -1 }));
  assert.throws(() => choose(plan, { sendFrom: 999999 }));
});

test('an explicitly marked Pi continuation is included as one displayed answer', () => {
  const messages = pair('one', 'first');
  Object.assign(messages[1], { sourceAgent: { agentId: 'pi' }, scope: 'normal', stopReason: 'length' });
  messages.push({ ...messages[1], continuation: true, stopReason: 'stop', blocks: [{ kind: 'text', text: 'second' }] });
  assert.deepEqual(cut(messages).turns, [['one', 'first\nsecond']]);
  assert.throws(() => cut(messages, 1));
});

test('only the completed final reply can be selected across tools', () => {
  const messages = pair('Read');
  messages.splice(1, 0, {role:'assistant',done:true,stopReason:'toolUse',text:'progress'});
  assert.throws(() => cut(messages,1));
  assert.deepEqual(cut(messages).turns,[['Read','Same']]);
});

test('a request gets one low privilege reference and keeps its original user input', () => {
  const context={systemPrompt:'unchanged',messages:[{role:'user',content:[{type:'text',text:'act'}]}]};
  const before=structuredClone(context), turns=cut(sample(),3).turns;
  const enriched=addReference(context,turns);
  assert.deepEqual(context,before);
  assert.equal(enriched.systemPrompt,context.systemPrompt);
  assert.equal(enriched.messages[0].content.at(-1).text,'act');
  assert.doesNotMatch(JSON.stringify(enriched),/Third|excluded|hidden/);
  assert.deepEqual(addReference(enriched,turns),enriched);
  const contextWindow = Buffer.byteLength(JSON.stringify(enriched)) + 2048 + 100;
  assert.deepEqual(addReference(context, turns, { contextWindow, maxTokens: 100 }), enriched);
  assert.throws(() => addReference(context, turns, { contextWindow, maxTokens: 101 }), /上下文不足/);
  assert.throws(() => addReference(context, turns, {}), /上下文不足/);
  assert.deepEqual(context, before);
});

test('a long single turn is not silently excluded from the execution history', () => {
  const { choose, selected } = require('../main/conversation/local-fork-text.cjs');
  const result = '回答'.repeat(5000);
  assert.deepEqual(selected(choose(cut(pair('request', result)), {})), [['request', result]]);
});

test('ordinary fork history accepts every registered Runner and verified runtime switches', () => {
  const { select } = require('../main/conversation/local-fork-source.cjs');
  const catalog = require('../main/agent-runtime/runtime-catalog');
  for (const { id } of catalog.runnerRuntimes()) {
    const messages = [...pair('Pi'), ...pair('Runner')];
    const last = messages.at(-1);
    delete last.stopReason;
    last.sourceAgent = { agentId: id };
    const sources = [{ adapterId: 'pi' }, { adapterId: id }];
    const native = { snapshot: { messages }, coverage: { complete: true, sources } };
    assert.deepEqual(select(native, [], undefined, []).turns, [['Pi', 'Same'], ['Runner', 'Same']], id);
    assert.deepEqual(select(native, [], 1, [], 'Same').turns, [['Pi', 'Same']]);
    native.localBusyRunnerIds = ['running'];
    assert.throws(() => select(native, [], undefined, []));
    delete native.localBusyRunnerIds;
    last.done = false;
    assert.throws(() => select(native, [], undefined, []));
    last.done = true;
    last.stopReason = 'aborted';
    assert.throws(() => select(native, [], undefined, []));
    sources[1].adapterId = 'account-sync';
    assert.throws(() => select(native, [], 1, [], 'Same'));
  }
});
