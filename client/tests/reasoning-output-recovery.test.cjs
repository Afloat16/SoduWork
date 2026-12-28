'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const stream = require('../main/pi-session/event-stream');
const continuation = require('../main/pi-session/output-continuation');

function fixture(replies) {
  const acc = stream.create(), calls = [];
  const session = {
    model: { maxTokens: 4096, contextWindow: 64000 },
    async prompt(text) {
      calls.push(text);
      acc.push({ type: 'agent_start' });
      acc.push({ type: 'message_end', message: { role: 'user', content: text } });
      const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
      if (reply.tool) {
        acc.push({ type: 'tool_execution_start', toolCallId: 'completed-tool', toolName: 'write', args: { path: 'result.txt' } });
        acc.push({ type: 'tool_execution_end', toolCallId: 'completed-tool', toolName: 'write',
          isError: Boolean(reply.error), result: { content: [{ type: 'text', text: reply.error || 'saved' }] } });
      }
      acc.push({ type: 'message_start', message: { role: 'assistant' } });
      acc.push({ type: 'message_end', message: { role: 'assistant', stopReason: reply.stop || 'length',
        content: reply.text ? [{ type: 'text', text: reply.text }] : [{ type: 'thinking', thinking: 'Bounded reasoning without an answer.' }] } });
      if (reply.pendingTool) acc.push({ type: 'tool_execution_start', toolCallId: 'pending-tool', toolName: 'write', args: {} });
      if (reply.pendingUi) acc.state.pendingUi = { type: 'confirmation' };
      acc.push({ type: 'agent_settled' });
    },
  };
  return { acc, session, calls };
}

test('one reasoning-only length stop gets a bounded same-session continuation', async () => {
  const f = fixture([{}, { text: 'Completed answer.', stop: 'stop' }]);
  const result = await continuation.complete(f.session, f.acc, 'Complete the request', {});
  assert.deepEqual(result, { continuations: 1, incomplete: false });
  assert.match(f.calls[1], /输出.*思考/);
  assert.match(f.calls[1], /较小|小步骤/);
  assert.equal(f.session.model.maxTokens, 4096);
  assert.equal(f.acc.snapshot().messages.filter(row => row.role === 'user').length, 1);
});

test('thinking without new tool progress cannot earn another reasoning recovery', async () => {
  for (const replies of [
    [{ tool: true }, { text: 'Partial answer' }, {}],
    [{ text: 'Partial answer' }, {}, {}],
  ]) {
    const f = fixture(replies);
    const result = await continuation.complete(f.session, f.acc, 'Complete the request', {});
    assert.equal(result.continuations, 2);
    assert.equal(result.incompleteReason, 'reasoning-limit');
    assert.equal(f.calls.length, 3);
  }
  const repeated = fixture([{}]);
  const result = await continuation.complete(repeated.session, repeated.acc, 'Complete the request', {}, { maxContinuations: 4 });
  assert.equal(result.continuations, 1);
  assert.equal(result.incompleteReason, 'reasoning-limit');
  assert.equal(repeated.calls.length, 2);
});

test('failed or denied tools cannot admit a further reasoning recovery', async () => {
  for (const error of ['Write failed.', 'Access denied by user or policy.']) {
    const f = fixture([{}, { tool: true, error }, { text: 'Should not run', stop: 'stop' }]);
    const result = await continuation.complete(f.session, f.acc, 'Write a report', {});
    assert.deepEqual(result, { continuations: 1, incomplete: true, incompleteReason: 'reasoning-limit' });
    assert.equal(f.calls.length, 2);
  }
  const f = fixture([{ tool: true, error: 'Access denied by user or policy.' }]);
  assert.equal((await continuation.complete(f.session, f.acc, 'Write a report', {})).continuations, 0);
});

test('reasoning recovery respects the total continuation cap and unsettled controls', async () => {
  for (const blocked of ['cap', 'cancel', 'permissions', 'tool']) {
    const f = fixture([{ pendingUi: blocked === 'permissions', pendingTool: blocked === 'tool' }]);
    const result = await continuation.complete(f.session, f.acc, 'Complete the request', {}, {
      maxContinuations: blocked === 'cap' ? 0 : 2,
      shouldStop: () => blocked === 'cancel' && f.calls.length > 0,
    });
    assert.equal(result.incomplete, true, blocked);
    assert.equal(result.continuations, 0, blocked);
    assert.equal(f.calls.length, 1, blocked);
  }
});

const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { pathToFileURL } = require('node:url');
const { resultState } = require('../main/pi-session/task-turn');
async function nativeFixture(t, opts = {}, thinkingLevel = 'medium') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-reasoning-recovery-'));
  const f = await require('../e2e/fixtures/resumed-pi.cjs').create(root, { signal: t.signal,
    modelOptions: { maxOutputTokens: 4096, reasoning: true, thinkingFormat: 'openai', supportsReasoningEffort: true, ...opts } });
  t.after(async () => { await f.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await f.open({ thinkingLevel });
  return f;
}
for (const withTool of [false, true]) {
  test('native Pi pauses on an empty final reply' + (withTool ? ' after a tool' : ' with billed tokens'), { timeout: 30000 }, async t => {
    const f = await nativeFixture(t);
    f.reply((body, count) => withTool && count === 1
      ? { tool: 'web_search', args: { query: 'once-before-empty' } }
      : { text: withTool ? '' : '  ' });
    const first = f.handle.submit('Check the isolated fixture.');
    const result = await first.completion;
    assert.equal(resultState(result), 'failed');
    assert.equal(result.failureKind, 'output-incomplete');
    assert.equal(f.handle.snapshot().completion.incompleteReason, 'missing-answer');
    assert.equal(f.requests.length, withTool ? 2 : 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.handle.snapshot().execution.modelRecovery.id, first.queueId);
    f.reply(() => ({ text: 'Finished from the previous checkpoint.' }));
    assert.equal(resultState(await f.handle.submit('Continue.').completion), 'completed');
    assert.equal(f.requests.length, withTool ? 3 : 2);
    if (withTool) {
      assert.ok(f.requests.at(-1).messages.some(row => row.role === 'tool'));
      assert.equal(fs.readFileSync(f.executed, 'utf8'), 'once-before-empty\n');
    }
  });
}

test('an empty terminal payload preserves text already delivered for the same message', () => {
  const acc = stream.create();
  acc.push({ type: 'agent_start' });
  acc.push({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: 'Already delivered.' } });
  acc.push({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: '  ' } });
  acc.push({ type: 'agent_settled' });
  assert.equal(acc.status(), 'idle');
  assert.equal(continuation.lastAssistantText(acc), 'Already delivered.');
});

function reasoningLength(response, outputTokens) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [delta, finish_reason] of [[{ role: 'assistant', reasoning_content: 'Preserved reasoning checkpoint.' }, null], [{}, 'length']]) {
    response.write('data: ' + JSON.stringify({ id: 'reasoning-fixture', object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason }],
      ...(finish_reason && Number.isInteger(outputTokens) ? { usage: { prompt_tokens: 32,
        completion_tokens: outputTokens, total_tokens: 32 + outputTokens } } : {}) }) + '\n\n');
  }
  response.end('data: [DONE]\n\n');
}

for (const withTool of [false, true]) {
  test('native Pi resumes reasoning truncation with lower effort and retained history' + (withTool ? ' after a tool' : ''), { timeout: 30000 }, async t => {
    const f = await nativeFixture(t);
    const id = f.handle.sessionId, thinking = f.handle.snapshot().thinking;
    f.reply((body, count) => {
      if (withTool && count === 1) return { tool: 'web_search', args: { query: 'once-before-reasoning-limit' } };
      if (count === (withTool ? 2 : 1)) return { respond: reasoningLength };
      assert.match(JSON.stringify(body.messages), /Previous report is preserved/);
      assert.equal(body.messages.filter(row => row.role === 'user' && JSON.stringify(row.content).includes('Complete the isolated request.')).length, 1);
      assert.match(JSON.stringify(body.messages.at(-1)), /较小的未完成步骤/);
      if (withTool) assert.ok(body.messages.some(row => row.role === 'tool'));
      return { text: 'Completed using the retained results.' };
    });
    const result = await f.handle.submit('Complete the isolated request.').completion;
    assert.equal(resultState(result), 'completed', JSON.stringify({ failure: result.failureKind, status: f.handle.snapshot().statusText }));
    assert.equal(f.requests.length, withTool ? 3 : 2);
    const recovery = f.requests.at(-1);
    assert.equal(recovery.max_tokens ?? recovery.max_completion_tokens, 4096);
    assert.equal(recovery.reasoning_effort, 'low');
    assert.doesNotMatch(JSON.stringify(recovery.messages), /Preserved reasoning checkpoint/);
    assert.ok(f.requests.slice(0, -1).every(row => (row.max_tokens ?? row.max_completion_tokens) === 4096 && row.reasoning_effort === 'medium'));
    assert.equal(f.handle.sessionId, id);
    assert.match(JSON.stringify(f.handle.snapshot().messages), /Preserved reasoning checkpoint/);
    assert.deepEqual(f.handle.snapshot().thinking, thinking);
    assert.equal(f.handle.snapshot().messages.filter(row => row.role === 'user').length, 2);
    if (withTool) assert.equal(fs.readFileSync(f.executed, 'utf8'), 'once-before-reasoning-limit\n');
    f.handle.close(); await f.open();
    assert.match(JSON.stringify(f.handle.snapshot().messages), /Completed using the retained results/);
    assert.ok(f.handle.snapshot().messages.some(row => row.blocks?.some(block =>
      block.text === 'Preserved reasoning checkpoint.' && block.reasoningPhase === 'limit')));
    assert.equal(f.handle.snapshot().messages.filter(row => row.role === 'user').length, 2);
  });
}

for (const [scenario, initial, thinkingLevelMap, expected] of [
  ['off has no wire value', 'off', undefined, 'low'],
  ['minimal maps to high', 'off', { minimal: 'high', low: 'low' }, 'low'],
  ['minimal is explicitly supported', 'high', { off: null, minimal: 'minimal', low: null }, 'minimal'],
  ['medium is the lowest supported effort', 'high', { off: null, minimal: null, low: null }, 'medium'],
]) {
  test(`native Pi lowers recovery effort when ${scenario}`, { timeout: 30000 }, async t => {
    const f = await nativeFixture(t, { thinkingLevelMap }, initial);
    f.reply(body => body.reasoning_effort === expected ? { text: 'A concise answer.' } : { respond: reasoningLength });
    const result = await f.handle.submit('Answer briefly.').completion;
    assert.equal(resultState(result), 'completed', f.handle.snapshot().statusText);
    assert.deepEqual(f.requests.map(body => body.reasoning_effort), [initial === 'off' ? undefined : initial, expected]);
    assert.ok(f.requests.every(body => (body.max_tokens ?? body.max_completion_tokens) === 4096));
    assert.equal(f.handle.snapshot().thinking.level, initial);
    f.reply(() => ({ text: 'Next answer.' }));
    assert.equal(resultState(await f.handle.submit('Another question.').completion), 'completed');
    assert.equal(f.requests.at(-1).reasoning_effort, f.requests[0].reasoning_effort);
  });
}

test('reasoning recovery preserves an explicit provider off value', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t, { thinkingLevelMap: { off: 'none' } }, 'off');
  f.reply((_body, count) => count === 1 ? { respond: reasoningLength } : { text: 'A concise answer.' });
  assert.equal(resultState(await f.handle.submit('Answer briefly.').completion), 'completed');
  assert.deepEqual(f.requests.map(body => body.reasoning_effort), ['none', 'none']);
});

for (const wire of ['low', 'none']) {
  test(`reasoning recovery never raises a mapped ${wire} effort`, { timeout: 30000 }, async t => {
    const f = await nativeFixture(t, { thinkingLevelMap: { off: null, minimal: null, low: null,
      medium: 'high', high: wire } }, 'high');
    f.reply(() => ({ respond: reasoningLength }));
    const result = await f.handle.submit('Answer briefly.').completion;
    assert.equal(result.failureKind, 'output-incomplete');
    assert.deepEqual(f.requests.map(body => body.reasoning_effort), [wire, wire]);
  });
}

test('repeated native reasoning truncation pauses queued work after one recovery', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t);
  f.reply(() => ({ respond: reasoningLength }));
  const first = f.handle.submit('Complete the first request.');
  const queued = f.handle.submit('Wait for the first request.');
  const result = await first.completion;
  assert.equal(result.failureKind, 'output-incomplete');
  assert.equal(f.requests.length, 2);
  assert.equal(f.handle.snapshot().execution.turnQueue.paused, true);
  assert.equal(f.handle.snapshot().execution.queue.length, 1);
  assert.equal(f.handle.snapshot().completion.incompleteReason, 'reasoning-limit');
  const phases = f.handle.snapshot().messages.flatMap(row => (row.blocks || [])
    .filter(block => block.text === 'Preserved reasoning checkpoint.').map(block => block.reasoningPhase));
  assert.deepEqual(phases, ['limit', 'recovery']);
  await new Promise(resolve => setImmediate(resolve));
  const retry = f.handle.snapshot().execution.modelRecovery;
  assert.equal(retry.id, first.queueId);
  f.reply(() => ({ text: 'Finished after explicit recovery.' }));
  assert.equal(f.handle.updateQueue(retry.id, 'retry-model').ok, true);
  assert.equal(f.handle.updateQueue(retry.id, 'retry-model').ok, false);
  assert.equal(resultState(await queued.completion), 'completed');
  assert.equal(f.requests.length, 4);
  assert.equal(f.requests[2].messages.filter(row => row.role === 'user' &&
    JSON.stringify(row.content).includes('Complete the first request.')).length, 1);
  assert.doesNotMatch(JSON.stringify(f.requests[2].messages), /Wait for the first request/);
  assert.match(JSON.stringify(f.requests[3].messages.at(-1)), /Wait for the first request/);
});

test('explicitly resuming a reasoning-limited Pi turn immediately lowers effort and preserves only useful history on the wire', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t);
  f.reply(() => ({ respond: reasoningLength }));
  const first = f.handle.submit('Finish the isolated response.');
  assert.equal((await first.completion).failureKind, 'output-incomplete');
  await new Promise(resolve => setImmediate(resolve));
  const retry = f.handle.snapshot().execution.modelRecovery;
  assert.equal(retry.id, first.queueId);
  f.reply(body => body.reasoning_effort === 'low' ? { text: 'Recovery answer.' } : { respond: reasoningLength });
  assert.equal(f.handle.updateQueue(retry.id, 'retry-model').ok, true);
  for (let i = 0; i < 160 && !JSON.stringify(f.handle.snapshot().messages).includes('Recovery answer.'); i++) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(f.requests.length, 3, 'the explicit retry should start with the lower effort');
  assert.equal(f.requests[2].reasoning_effort, 'low');
  assert.doesNotMatch(JSON.stringify(f.requests[2].messages), /Preserved reasoning checkpoint/);
  assert.match(JSON.stringify(f.requests[2].messages), /Finish the isolated response/);
  assert.match(JSON.stringify(f.handle.snapshot().messages), /Recovery answer/);
});

test('a model without thinking controls keeps its output budget and stops after an unsuccessful explicit recovery', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t, { reasoning: false, thinkingMode: 'none', thinkingFormat: '',
    supportsReasoningEffort: false, maxOutputTokens: 16384 }, 'off');
  f.reply(() => ({ respond: reasoningLength }));
  const original = f.handle.submit('Draw the isolated landmark.');
  assert.equal((await original.completion).failureKind, 'output-incomplete');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.requests.length, 2);
  assert.equal(f.handle.updateQueue(original.queueId, 'retry-model').ok, true);
  for (let i = 0; i < 160 && (f.requests.length < 3 || !f.handle.snapshot().execution.modelRecovery); i++) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(f.requests.length, 3, 'the user-authorized recovery must not repeat an equally stalled request');
  assert.ok(f.requests.every(body => (body.max_tokens ?? body.max_completion_tokens) === 16384 &&
    body.reasoning_effort === undefined && body.thinking === undefined));
  assert.equal(f.handle.snapshot().completion.incompleteReason, 'reasoning-limit');
  assert.doesNotMatch(JSON.stringify(f.requests[2].messages), /Preserved reasoning checkpoint/);
  assert.match(JSON.stringify(f.requests[2].messages), /Draw the isolated landmark/);
  assert.equal(fs.existsSync(f.executed), false);
});

test('a new ordinary message can follow a reasoning limit without replaying the failed request', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t);
  f.reply(() => ({ respond: reasoningLength }));
  const first = f.handle.submit('Finish the first task.', [], { submissionId: 'first' });
  assert.equal((await first.completion).failureKind, 'output-incomplete');
  await new Promise(resolve => setImmediate(resolve));
  const retry = f.handle.snapshot().execution.modelRecovery;
  assert.equal(f.handle.submit('Finish the first task.', [], { submissionId: 'first' }).queueId, first.queueId);
  assert.deepEqual(f.handle.snapshot().execution.modelRecovery, retry);
  f.reply(() => ({ text: 'Finished from the previous request.' }));
  const next = f.handle.submit('Continue with a shorter answer.', [], { submissionId: 'next' });
  assert.equal(next.queued, false);
  assert.equal(resultState(await next.completion), 'completed');
  assert.equal(f.requests.length, 3);
  assert.match(JSON.stringify(f.requests[2].messages.at(-1)), /Continue with a shorter answer/);
  assert.doesNotMatch(JSON.stringify(f.requests[2].messages), /Preserved reasoning checkpoint/);
  assert.equal(f.handle.updateQueue(retry.id, 'retry-model').ok, false);
});

test('native reasoning recovery never executes a length-truncated tool call', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t);
  f.reply((_body, count) => {
    if (count === 1) return { tool: 'web_search', args: { query: 'completed-once' } };
    if (count === 2) return { respond(response) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [delta, finish_reason] of [[{ role: 'assistant', tool_calls: [{ index: 0, id: 'truncated-call',
        type: 'function', function: { name: 'web_search', arguments: '{"query":"must-not-run"}' } }] }, null], [{}, 'length']]) {
        response.write('data: ' + JSON.stringify({ id: 'truncated-fixture', object: 'chat.completion.chunk',
          choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
      }
      response.end('data: [DONE]\n\n');
    } };
    if (count === 3) return { respond: reasoningLength };
    return { text: 'Completed from retained tool results.' };
  });
  assert.equal(resultState(await f.handle.submit('Complete the isolated request.').completion), 'completed');
  assert.equal(f.requests.length, 4);
  assert.equal(fs.readFileSync(f.executed, 'utf8'), 'completed-once\n');
  const rejected = f.handle.snapshot().tools.find(tool => tool.id === 'truncated-call');
  assert.equal(rejected.isError, true);
  assert.equal(rejected.state, 'error');
});

test('cancelling native reasoning recovery prevents another request', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t);
  let arrived, release;
  const started = new Promise(resolve => { arrived = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  f.reply(async (_body, count) => {
    if (count === 1) return { respond: reasoningLength };
    arrived(); await wait;
    return { respond: reasoningLength };
  });
  const pending = f.handle.submit('Complete the isolated request.');
  await started;
  f.handle.cancel(); release();
  assert.equal((await pending.completion).cancelled, true);
  assert.equal(f.requests.length, 2);
  assert.equal(f.handle.snapshot().execution.running, false);
  assert.equal(fs.existsSync(f.executed), false);
});

test('an off model that still reasons retains its budget for the recovery and its tool results', {timeout: 30000}, async t => {
  const f = await nativeFixture(t, { reasoning: false, thinkingMode: 'none', thinkingFormat: '', supportsReasoningEffort: false, maxOutputTokens: 16384 });
  f.reply((body, count) => {
    assert.equal(body.reasoning_effort, undefined);
    assert.equal(body.enable_thinking, undefined);
    assert.equal(body.thinking, undefined);
    if (count === 1) return { respond: reasoningLength };
    if (count === 2) {
      assert.match(JSON.stringify(body.messages.filter(row => row.role === 'system')), /<style>main\{display:grid/);
      assert.equal(body.max_tokens ?? body.max_completion_tokens, 16384);
      assert.doesNotMatch(JSON.stringify(body.messages), /Preserved reasoning checkpoint/);
      assert.match(JSON.stringify(body.messages), /随便/);
      return {tool: 'web_search', args: {query: 'do-one-step'}};
    }
    assert.equal(body.max_tokens ?? body.max_completion_tokens, 16384);
    assert.doesNotMatch(JSON.stringify(body.messages), /Preserved reasoning checkpoint/);
    assert.equal(body.messages.at(-1).role, 'tool');
    return {text: 'Completed with the saved choices.'};
  });
  const result = await f.handle.submit('做一个室内设计的平面图，户型和风格都随便。').completion;
  assert.equal(resultState(result), 'completed');
  assert.equal(f.requests.length, 3);
  assert.equal(fs.readFileSync(f.executed, 'utf8'), 'do-one-step\n');
});

test('an auto-detected gateway alias can finish after a thinking-only length stop', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t, { id: 'gateway-chat-large', label: 'GLM 5.3 Flash',
    thinkingMode: 'auto', reasoning: undefined, thinkingFormat: undefined,
    supportsReasoningEffort: undefined, maxOutputTokens: 16384 });
  f.reply((body, count) => {
    const limit = body.max_tokens ?? body.max_completion_tokens;
    if (count === 1 || limit < 4096) return { respond: reasoningLength };
    return { text: 'Finished within the configured output limit.' };
  });
  const result = await f.handle.submit('Give a concise answer.').completion;
  assert.equal(resultState(result), 'completed', result.reason);
  assert.deepEqual(f.requests.map(body => body.max_tokens ?? body.max_completion_tokens), [16384, 16384]);
  assert.ok(f.requests.every(body => body.reasoning_effort === undefined && body.thinking === undefined));
});

test('private MiniMax M4 clamps saved off before the first call and keeps low across a tool and recovery', { timeout: 30000 }, async t => {
  const id = 'local:model-' + '2'.repeat(32);
  t.mock.method(require('../main/local-model-store.cjs'), 'resolve', () => ({ localOnly: true, modelRef: id,
    name: 'minimax-m4', label: 'Local chat', key: '', authMode: 'none', modality: 'chat', config: { thinkingMode: 'auto' } }));
  const prepared = await require('../main/pi-session/model-config').fetchModel(null, id, 1000,
    () => assert.fail('private lookup cannot contact Hub'), false, 'pi', { allowLocal: true });
  assert.equal(prepared.ok, true);
  const { baseUrl, ...metadata } = prepared.model;
  const f = await nativeFixture(t, metadata, 'off');
  f.reply((body, count) => {
    if (count === 1) return { tool: 'web_search', args: { query: 'verified-once' } };
    if (count === 2 || body.reasoning_effort !== 'low') return { respond: res => reasoningLength(res, 16384) };
    return { text: 'Finished using the verified result.' };
  });
  const result = await f.handle.submit('继续').completion;
  assert.deepEqual(f.requests.map(body => [body.model, body.reasoning_effort, body.max_tokens ?? body.max_completion_tokens]),
    Array(3).fill(['minimax-m4', 'low', 16384]));
  assert.equal(resultState(result), 'completed', result.reason);
  assert.equal(f.requests.at(-1).messages.filter(row => row.role === 'tool').length, 1);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).messages), /Preserved reasoning checkpoint/);
  assert.equal(fs.readFileSync(f.executed, 'utf8'), 'verified-once\n');
  assert.doesNotMatch(fs.readFileSync(f.resumePath, 'utf8'), /minimax-m4/i);
});

test('manual continue after a tool and two cutoffs reuses the result at low effort, including after reopen', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t, { id: 'MiniMax-M4-Highspeed', maxOutputTokens: 8192 }, 'high');
  f.reply((_body, count) => count === 1 ? { tool: 'web_search', args: { query: 'single-result' } }
    : { respond: res => reasoningLength(res, 8192) });
  assert.equal((await f.handle.submit('Verify the fixture and summarize.').completion).failureKind, 'output-incomplete');
  assert.deepEqual(f.requests.map(row => row.reasoning_effort), ['high', 'high', 'low']);
  f.handle.close();
  await f.open({ thinkingLevel: 'high' });
  f.reply((_body, count) => count === 4 ? { tool: 'web_search', args: { query: 'second-result' } }
    : { text: 'Verified and summarized.' });
  assert.equal(resultState(await f.handle.submit('继续').completion), 'completed');
  assert.deepEqual(f.requests.slice(3).map(row => row.reasoning_effort), ['low', 'low']);
  for (const body of f.requests.slice(3)) {
    assert.match(JSON.stringify(body.messages), /Verify the fixture and summarize/);
    assert.doesNotMatch(JSON.stringify(body.messages), /Preserved reasoning checkpoint|soduwork-internal-output-continue/);
    assert.equal(body.max_tokens ?? body.max_completion_tokens, 8192);
  }
  assert.equal(fs.readFileSync(f.executed, 'utf8'), 'single-result\nsecond-result\n');
  assert.equal(resultState(await f.handle.submit('A new question.').completion), 'completed');
  assert.equal(f.requests.at(-1).reasoning_effort, 'high');
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).messages), /Preserved reasoning checkpoint/);
});

test('OpenRouter uses its nested effort even when the top-level parameter is unsupported', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t, { thinkingMode: 'always', thinkingFormat: 'openrouter', supportsReasoningEffort: false }, 'high');
  f.reply((_body, count) => count === 1 ? { respond: reasoningLength } : { text: 'Done.' });
  assert.equal(resultState(await f.handle.submit('Check the fixture.').completion), 'completed');
  assert.deepEqual(f.requests.map(body => body.reasoning?.effort), ['medium', 'low']);
  assert.ok(f.requests.every(body => body.reasoning_effort === undefined));
});

test('a private OpenAI-compatible server receives its declared off value in an ordinary Pi turn', { timeout: 30000 }, async t => {
  const id = 'local:model-' + '7'.repeat(32);
  const declaration = { thinkingMode: 'none', thinkingFormat: 'openai', thinkingLevelMap: { off: 'none' }, maxOutputTokens: 16384 };
  t.mock.method(require('../main/local-model-store.cjs'), 'resolve', () => ({ localOnly: true, modelRef: id,
    name: 'private-alias', key: '', authMode: 'none', modality: 'chat', config: declaration }));
  const prepared = await require('../main/pi-session/model-config').fetchModel(null, id, 1000,
    () => assert.fail('private model lookup cannot contact Hub'), false, 'pi', { allowLocal: true });
  assert.equal(prepared.ok, true);
  const { baseUrl, ...metadata } = prepared.model;
  const f = await nativeFixture(t, metadata, 'off');
  f.reply(body => body.reasoning_effort === 'none' ? { text: 'Done.' } : { respond: reasoningLength });
  const result = await f.handle.submit('Reply briefly.').completion;
  assert.equal(resultState(result), 'completed', result.reason);
  assert.deepEqual(f.requests.map(body => [body.model, body.reasoning_effort]), [['private-alias', 'none']]);
});

test('Pi recovers a truncated page update with a targeted edit and returns to its ordinary toolset', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t, { id: 'gateway-chat-large', thinkingMode: 'auto',
    reasoning: undefined, thinkingFormat: undefined, supportsReasoningEffort: undefined, maxOutputTokens: 16384 });
  const file = path.join(f.cwd, 'scene.html'), before = '<main>Old scene</main>', after = '<main>Updated scene</main>';
  fs.writeFileSync(file, before);
  const guide = path.join(f.cwd, 'SKILL.md');
  fs.writeFileSync(guide, 'Keep the existing page layout.');
  const names = body => body.tools.map(tool => tool.function.name);
  f.reply((body, count) => {
    if (count === 1) return { tool: 'read', args: { path: file } };
    if (count === 2) return { tool: 'read', args: { path: guide } };
    if (count === 3 || (count === 4 && names(body).includes('write'))) return { respond: reasoningLength };
    if (count === 4) {
      return { tool: 'edit', args: { path: file, edits: [{ oldText: before, newText: after }] } };
    }
    return { text: 'Updated scene.html.' };
  });

  const fileUrl = pathToFileURL(file).href;
  const result = await f.handle.submit(fileUrl + '请把这个页面继续完善，让长城更逼真。').completion;
  assert.equal(resultState(result), 'completed', result.reason);
  assert.equal(fs.readFileSync(file, 'utf8'), after);
  assert.deepEqual(f.handle.snapshot().tools.map(tool => [tool.name, tool.state]), [['read', 'done'], ['read', 'done'], ['edit', 'done']]);
  assert.equal(f.requests.length, 5);
  assert.ok(names(f.requests[0]).includes('write'));
  const recovery = f.requests[3], instruction = JSON.stringify(recovery.messages.at(-1).content);
  assert.ok(names(recovery).includes('edit'));
  assert.ok(!names(recovery).includes('write'));
  assert.equal(recovery.max_tokens ?? recovery.max_completion_tokens, 16384);
  assert.match(instruction, /scene\.html/);
  assert.doesNotMatch(instruction, /SKILL\.md/);
  const toolResults = recovery.messages.filter(row => row.role === 'tool');
  assert.equal(toolResults.length, 2);
  assert.match(JSON.stringify(toolResults[0].content), /Old scene/);
  assert.match(JSON.stringify(toolResults[1].content), /Keep the existing page layout/);
  assert.deepEqual(names(f.requests[4]), names(f.requests[0]));
  assert.match(JSON.stringify(f.handle.snapshot().messages), /Updated scene\.html/);
});

test('a private model at off recovers a reasoning-only 16384-token stop by writing the requested standalone HTML', { timeout: 30000 }, async t => {
  const id = 'local:model-' + '4'.repeat(32);
  const f = await nativeFixture(t, { id, modelRef: id, wireModelId: 'private-fixture-alias', localOnly: true,
    thinkingMode: 'auto', reasoning: false, thinkingFormat: '', supportsReasoningEffort: false, maxOutputTokens: 16384 }, 'off');
  const request = '用 HTML 和 SVG 创建一个骑自行车的动画，保存为 cycling.html。';
  const filename = 'cycling.html';
  const html = '<!doctype html><html><title>Cycling</title><svg viewBox="0 0 100 50"><g><circle cx="20" cy="35" r="8"/><circle cx="50" cy="35" r="8"/><path d="M20 35L32 18L50 35H20"/><animateTransform attributeName="transform" type="translate" from="0 0" to="42 0" dur="2s" repeatCount="indefinite"/></g></svg></html>';
  f.reply((body, count) => {
    if (count === 1) return { respond: reasoningLength };
    const latest = body.messages.at(-1);
    if (latest.role === 'user') {
      if (!JSON.stringify(latest.content).includes(request)) return { respond: reasoningLength };
      return { tool: 'write', args: { path: filename, content: html } };
    }
    return { text: '[cycling.html](cycling.html)' };
  });
  const result = await f.handle.submit(request).completion;
  assert.equal(resultState(result), 'completed', result.reason);
  assert.equal(fs.readFileSync(path.join(f.cwd, filename), 'utf8'), html);
  const [initial, recovery, afterWrite] = f.requests;
  assert.equal(f.requests.length, 3);
  assert.equal(f.handle.snapshot().thinking.level, 'off');
  for (const body of f.requests) {
    assert.equal(body.model, 'private-fixture-alias');
    assert.equal(body.max_tokens ?? body.max_completion_tokens, 16384);
    assert.equal(body.thinking, undefined);
    assert.equal(body.reasoning_effort, undefined);
  }
  assert.ok(JSON.stringify(recovery.messages.at(-1).content).includes(request));
  assert.deepEqual(recovery.tools, initial.tools);
  assert.doesNotMatch(JSON.stringify(recovery.messages), /Preserved reasoning checkpoint/);
  assert.deepEqual(afterWrite.tools, initial.tools);
  assert.deepEqual(f.handle.snapshot().tools.map(tool => [tool.name, tool.state]), [['write','done']]);
});

test('Pi can start a new file after two reasoning-only cutoffs and restores its tools for the result', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t, { reasoning: false, thinkingMode: 'none', thinkingFormat: '',
    supportsReasoningEffort: false, maxOutputTokens: 16384 }, 'off');
  const request = '创建一个 HTML，内容是 SVG 绘制的时钟。';
  const html = '<!doctype html><title>Clock</title><svg><circle r="20" cx="22" cy="22"/></svg>';
  f.reply((body, count) => {
    if (count <= 2) return { respond: reasoningLength };
    if (count === 3) return { tool: 'write', args: { path: 'clock.html', content: html } };
    return { text: '[clock.html](clock.html)' };
  });
  const result = await f.handle.submit(request).completion;
  assert.equal(resultState(result), 'completed', result.reason);
  assert.equal(f.requests.length, 4);
  const [initial, retry, focused, afterWrite] = f.requests;
  assert.deepEqual(retry.tools, initial.tools);
  assert.match(JSON.stringify(retry.messages.at(-1).content), /最小可用初稿/);
  const names = body => body.tools.map(tool => tool.function.name);
  assert.ok(names(focused).includes('write') && names(focused).includes('read'));
  assert.ok(names(focused).length < names(initial).length);
  assert.ok(names(focused).every(name => names(initial).includes(name)));
  assert.deepEqual(afterWrite.tools, initial.tools);
  assert.equal(afterWrite.messages.at(-1).role, 'tool');
  for (const body of [focused, afterWrite]) {
    assert.equal(body.max_tokens ?? body.max_completion_tokens, 16384);
    assert.equal(body.reasoning_effort, undefined);
    assert.equal(body.thinking, undefined);
    const wire = JSON.stringify(body.messages);
    assert.equal(wire.split(request).length, 2);
    assert.equal(wire.split(continuation.MARKER).length, 2);
    assert.doesNotMatch(wire, /Preserved reasoning checkpoint/);
    assert.match(wire, /Previous report is preserved/);
  }
  assert.ok(JSON.stringify(focused.messages.at(-1).content).includes(request));
  assert.equal(fs.readFileSync(path.join(f.cwd, 'clock.html'), 'utf8'), html);
  assert.deepEqual(f.handle.snapshot().tools.map(tool => [tool.name, tool.state]), [['write', 'done']]);
  f.handle.close();
  await f.open();
  const snapshot = f.handle.snapshot();
  assert.equal(snapshot.messages.filter(row => row.role === 'user').length, 2);
  assert.match(JSON.stringify(snapshot.messages.at(-1)), /clock\.html/);
  assert.ok(!snapshot.completion.incompleteReason);
});

test('new local Pi chat recovers a 3D scene without a named file after two thinking-only stops', { timeout: 30000 }, async t => {
  const id = 'local:model-' + '6'.repeat(32);
  const f = await nativeFixture(t, { id, modelRef: id, wireModelId: 'scene-fixture', localOnly: true,
    reasoning: false, thinkingMode: 'none', thinkingFormat: '', supportsReasoningEffort: false, maxOutputTokens: 16384 }, 'off');
  f.handle.close();
  await f.open({ resumePath: undefined, thinkingLevel: 'off' });
  const request = '你做一个3D的美丽的乡村。要求非常的精美。';
  const names = body => body.tools.map(tool => tool.function.name);
  f.reply(body => {
    if (body.messages.at(-1).role === 'tool') return { text: 'Saved scene.js.' };
    if (names(body).includes('bash')) return { respond: response => reasoningLength(response, 16384) };
    return { tool: 'write', args: { path: 'scene.js', content: 'const scene = {};' } };
  });
  const result = await f.handle.submit(request).completion;
  assert.equal(resultState(result), 'completed', result.reason);
  assert.equal(f.requests.length, 4);
  const [initial, draft, focused, afterWrite] = f.requests;
  assert.match(JSON.stringify(initial.messages.at(-1)), /最小可运行/);
  assert.match(JSON.stringify(draft.messages.at(-1)), /最小可用初稿/);
  assert.ok(names(focused).includes('write') && names(focused).includes('read'));
  assert.deepEqual(afterWrite.tools, initial.tools);
  for (const body of f.requests) {
    assert.equal(body.max_tokens ?? body.max_completion_tokens, 16384);
    assert.equal(body.reasoning_effort, undefined);
    assert.equal(body.thinking, undefined);
    const wire = JSON.stringify(body.messages);
    assert.equal(wire.split(request).length, 2);
    assert.doesNotMatch(wire, /Preserved reasoning checkpoint/);
  }
  assert.deepEqual(f.handle.snapshot().tools.map(tool => [tool.name, tool.state]), [['write', 'done']]);
  assert.equal(fs.readFileSync(path.join(f.cwd, 'scene.js'), 'utf8'), 'const scene = {};');
  assert.doesNotMatch(JSON.stringify(f.handle.snapshot().messages), /最小可运行/);
  f.reply(() => ({ text: 'A short answer.' }));
  await f.handle.submit('Explain the result.').completion;
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).messages), /最小可运行/);
});

test('new-file recovery uses one remaining slot, then waits for an explicit continuation even across reopen', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t);
  f.handle.close();
  await f.open({ resolveConnectors: async () => ({ guide: 'Previous connector context' }) });
  const request = 'Create a clock.html file using #fixture.';
  f.reply(() => ({ respond: reasoningLength }));
  const initial = f.handle.submit(request, [], { interactiveConnectors: true, submissionId: 'file-fixture' });
  assert.equal((await initial.completion).failureKind, 'output-incomplete');
  assert.equal(f.requests.length, 3);
  assert.match(JSON.stringify(f.requests[0].messages.at(-1).content), /Previous connector context/);
  assert.equal(f.handle.snapshot().completion.incompleteReason, 'reasoning-limit');
  assert.equal(f.handle.snapshot().tools.length, 0);
  f.handle.close();
  const resolveConnectors = t.mock.fn(async () => ({ guide: 'Current connector context' }));
  await f.open({ resolveConnectors });
  f.reply((_body, count) => count === 4
    ? { tool: 'write', args: { path: 'clock.html', content: '<title>Clock</title>' } }
    : { text: 'Saved clock.html.' });
  const continuation = f.handle.submit('继续', [], { interactiveConnectors: true, submissionId: 'continue-file' });
  assert.equal(resultState(await continuation.completion), 'completed');
  const resumed = f.requests[3];
  assert.ok(JSON.stringify(resumed.messages.at(-1).content).includes(request));
  assert.equal(resolveConnectors.mock.callCount(), 0);
  assert.doesNotMatch(JSON.stringify(resumed.messages), /Preserved reasoning checkpoint|Previous connector context|Current connector context/);
  assert.deepEqual(resumed.tools, f.requests[2].tools);
  assert.deepEqual(f.requests[4].tools, f.requests[0].tools);
  assert.equal(fs.readFileSync(path.join(f.cwd, 'clock.html'), 'utf8'), '<title>Clock</title>');
  assert.equal(f.handle.snapshot().tools.length, 1);
});

test('an explicit continue can recover an older file request but cannot skip another user message', () => {
  const { resume } = require('../main/pi-session/edit-recovery.cjs');
  const { augment } = require('../main/pi-session/connector-context.cjs');
  const { skillReminder } = require('../main/conversation/agent-contract');
  const user = (content, timestamp) => ({ role: 'user', content, timestamp });
  const cutoff = { role: 'assistant', stopReason: 'length', content: [{ type: 'thinking', thinking: 'Unfinished' }] };
  const task = '你做一个3D的美丽的乡村。要求非常的精美。';
  const original = user(augment(task, 'Old tools'), 1);
  const retry = user(continuation.continuationPrompt(1, 'reasoning-limit'), 2);
  const sent = user(augment('继续', 'Current tools'), 3);
  const skills = [{ name: 'test', description: 'Isolated guide' }];
  const followup = user(sent.content + '\n\n' + skillReminder(skills), 3);
  const session = {
    sessionManager: { getBranch: () => [original, cutoff, retry, cutoff, sent].map(message => ({ type: 'message', message })) },
    resourceLoader: { getSkills: () => ({ skills }) },
    getActiveToolNames: () => ['read', 'write', 'bash'],
  };
  const projected = resume({ messages: [original, retry, followup] }, session);
  assert.equal(projected.messages.at(-1).content[0].text, task);
  assert.ok(projected.messages.at(-1).content[1].text.includes(followup.content));
  assert.deepEqual(projected.messages.at(-2).toolsRemoved, [{ name: 'bash' }]);
  for (const correction of ['继续\n\n别写文件', sent.content + '\n请先说明', '继续\n\n<soduwork-conversation-connectors>文字</soduwork-conversation-connectors>']) {
    const context = { messages: [original, retry, user(correction, 3)] };
    assert.equal(resume(context, session), context);
  }
  for (const extra of [user('仅说明思路', 4), { role: 'toolResult' }, { role: 'assistant', content: 'Done.' }]) {
    const context = { messages: [original, retry, extra, followup] };
    assert.equal(resume(context, session), context);
  }
});

test('file recovery requires a creation request and a clean tool boundary', async () => {
  const { newFileRequest } = require('../main/pi-session/edit-recovery.cjs');
  for (const text of ['帮我做个精美的 3D 小镇', '创建一个三维森林场景', 'Build a 3D village.']) {
    assert.equal(newFileRequest(text), true, text);
  }
  for (const text of ['如何创建 HTML 文件？', '创建一个 HTML 示例，只输出代码', 'Write an explanation of HTML.',
    '做一个3D场景的方案', '你做一个 3D 村庄，只给我代码', '制作一个三维小镇，先别写文件', '做一个3D的乡村图片',
    '做一个3D村庄，不写文件', '做一个3D场景，别保存', '创建一个三维数组', '生成一个三维向量',
    '做一个3D风景图', '做一个3D村庄，请勿创建文件', '做一个三维场景，仅返回代码', 'Build a 3D scene, no file.',
    '做一个3D打印机介绍', '写一首关于3D的诗', 'Make a 3D illustration', 'Build a 3D scene without files',
    '做一个总结\n<soduwork-input-attachments>创建一个3D城市</soduwork-input-attachments>',
    '创建文档前先给我确认', 'Create a webpage without writing files', '设计标题\n<soduwork-input-attachments>创建网页</soduwork-input-attachments>']) {
    assert.equal(newFileRequest(text), false, text);
  }
  for (const [second, writable, cancel] of [
    [{}, false, false], [{}, true, true], [{ pendingUi: true }, true, false],
    [{ tool: true, error: 'Write failed.' }, true, false], [{ stop: 'stop' }, true, false],
  ]) {
    const f = fixture([{}, second]);
    f.session.getActiveToolNames = () => writable ? ['write'] : ['read'];
    await continuation.complete(f.session, f.acc, '创建一个 HTML 文件', {}, {
      fileCreation: true, shouldStop: () => cancel && f.calls.length === 2,
    });
    assert.equal(f.calls.length, 2);
  }
});

test('read-only Pi keeps the same tool boundary after the same HTML request hits its thinking limit', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t, { reasoning: false, thinkingMode: 'none', maxOutputTokens: 16384 }, 'off');
  f.handle.close();
  await f.open({ readOnly: true, accessPolicy: require('../main/access-control/policy').create('readonly', f.cwd) });
  f.reply(() => ({ respond: reasoningLength }));
  const result = await f.handle.submit('创建一个 HTML 文件，用 SVG 展示骑自行车动画，保存为 cycling.html。').completion;
  assert.equal(result.failureKind, 'output-incomplete');
  assert.equal(f.requests.length, 2);
  for (const body of f.requests) assert.ok(!body.tools.some(tool => tool.function.name === 'write'));
  assert.doesNotMatch(JSON.stringify(f.requests[1].messages.at(-1)), /<svg/);
  assert.equal(fs.existsSync(path.join(f.cwd, 'cycling.html')), false);
});

for (const [request, file] of [['Write the numbers 3 and 7 to totals.csv.', 'totals.csv'],
  ['Définis le mot « vélo » en une phrase, sans créer de fichier.', '']]) {
  test('no-progress recovery preserves the user request, scope and normal tools for ' + (file || 'an explanation'), { timeout: 30000 }, async t => {
    const f = await nativeFixture(t);
    f.reply((body, count) => {
      if (count === 1) return { respond: reasoningLength };
      const latest = body.messages.at(-1);
      if (latest.role === 'tool') return { text: 'Saved totals.csv.' };
      assert.ok(JSON.stringify(latest.content).includes(request));
      return file ? { tool: 'write', args: { path: file, content: '3,7\n' } } : { text: 'Un vélo est un véhicule à deux roues.' };
    });
    const result = await f.handle.submit(request).completion;
    assert.equal(resultState(result), 'completed', result.reason);
    assert.deepEqual(f.requests[1].tools, f.requests[0].tools);
    const input = f.requests[1].messages.filter(row => row.role === 'user' && JSON.stringify(row.content).includes(request));
    assert.equal(input.length, 1);
    assert.deepEqual(f.handle.snapshot().tools.map(tool => tool.name), file ? ['write'] : []);
    if (file) assert.equal(fs.readFileSync(path.join(f.cwd, file), 'utf8'), '3,7\n');
  });
}

test('recovering an explanation about an existing file preserves the original tools and does not suggest an edit', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t);
  const source = path.join(f.cwd, 'guide.html');
  fs.writeFileSync(source, '<main>Guide</main>');
  f.reply((_body, count) => {
    if (count === 1) return { tool: 'read', args: { path: source } };
    if (count === 2) return { respond: reasoningLength };
    return { text: 'The page contains a main element.' };
  });
  const url = pathToFileURL(source).href;
  const result = await f.handle.submit(url + '请解释这个页面，先不要修改。').completion;
  assert.equal(resultState(result), 'completed', result.reason);
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.requests[2].tools, f.requests[0].tools);
  assert.doesNotMatch(JSON.stringify(f.requests[2].messages.at(-1).content), /guide\.html/);
  assert.equal(fs.readFileSync(source, 'utf8'), '<main>Guide</main>');
  assert.deepEqual(f.handle.snapshot().tools.map(row => row.name), ['read']);
});

for (const followup of ['继续', 'Explain the difference between two colors.']) {
  test('a reopened truncated file edit respects the new user message: ' + followup, { timeout: 30000 }, async t => {
    const f = await nativeFixture(t);
    const file = path.join(f.cwd, 'scene.html'), before = '<p>draft</p>', after = '<p>ready</p>';
    fs.writeFileSync(file, before);
    f.reply((_body, count) => count === 1 ? { tool: 'read', args: { path: file } } : { respond: reasoningLength });
    const original = pathToFileURL(file).href + '请继续完善这个文件。';
    assert.equal((await f.handle.submit(original).completion).failureKind, 'output-incomplete');
    assert.equal(f.requests.length, 3);
    const sessionId = f.handle.sessionId;
    f.handle.close();
    await f.open();

    f.reply((body, count) => {
      if (count === 4 && followup === '继续') {
        if (body.tools.some(tool => tool.function.name === 'write')) return { respond: reasoningLength };
        return { tool: 'edit', args: { path: file, edits: [{ oldText: before, newText: after }] } };
      }
      return { text: followup === '继续' ? 'Applied the change.' : 'The colors have different hues.' };
    });
    const result = await f.handle.submit(followup).completion;
    assert.equal(resultState(result), 'completed', result.reason);
    assert.equal(f.handle.sessionId, sessionId);
    const wire = f.requests[3];
    if (followup === '继续') {
      assert.equal(f.requests.length, 5);
      assert.match(JSON.stringify(wire.messages.at(-1).content), /scene\.html/);
      assert.ok(!wire.tools.some(tool => tool.function.name === 'write'));
      assert.ok(wire.messages.some(row => row.role === 'tool' && JSON.stringify(row.content).includes(before)));
      assert.doesNotMatch(JSON.stringify(wire.messages), /Preserved reasoning checkpoint/);
      assert.equal(wire.messages.filter(row => row.role === 'user' && JSON.stringify(row.content).includes(original)).length, 1);
      assert.equal(fs.readFileSync(file, 'utf8'), after);
    } else {
      assert.equal(f.requests.length, 4);
      assert.deepEqual(wire.tools, f.requests[0].tools);
      assert.doesNotMatch(JSON.stringify(wire.messages.at(-1).content), /scene\.html/);
      assert.equal(resultState(await f.handle.submit('继续').completion), 'completed');
      assert.equal(f.requests.length, 5);
      assert.deepEqual(f.requests[4].tools, f.requests[0].tools);
      assert.doesNotMatch(JSON.stringify(f.requests[4].messages.at(-1).content), /scene\.html/);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
    }
  });
}

test('a partial edit must be supported by the current request, its own read result and available tools', () => {
  const { forReadFile } = require('../main/pi-session/edit-recovery.cjs');
  for (const [why, options] of [
    ['full rewrite requested', { request: 'Update scene.html with a full rewrite.' }],
    ['write explicitly requested', { request: 'Update scene.html now. Use write for the change.' }],
    ['read failed', { isError: true }],
    ['other directory', { request: 'Update other/scene.html now.' }],
    ['different read receipt', { resultId: 'unrelated' }],
    ['edit is not enabled', { tools: ['read', 'write'] }],
  ]) {
    const context = { messages: [
      { role: 'user', content: options.request || 'Update scene.html now.' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'scene.html' } }] },
      { role: 'toolResult', toolName: 'read', toolCallId: options.resultId || 'read-1', isError: !!options.isError,
        content: [{ type: 'text', text: options.isError ? 'Access denied.' : '<p>Old scene</p>' }] },
      { role: 'user', content: continuation.continuationPrompt(1, 'reasoning-limit') },
    ] };
    assert.equal(forReadFile(context, 0, options.tools || ['edit', 'read', 'write']), context, why);
  }
});

test('terminal thinking stops keep a recoverable reason without starting another request', async () => {
  for (const [first, second] of [['length', 'stop'], ['stop', 'length'], ['stop', 'stop']]) {
    const f = fixture([{stop:first}, {stop:second}]);
    const result = await continuation.complete(f.session, f.acc, 'Complete the request', {});
    assert.equal(result.continuations, 1);
    assert.equal(result.incomplete, true);
    assert.equal(result.incompleteReason, second === 'stop' ? 'missing-answer' : 'reasoning-limit');
    assert.equal(f.calls.length, 2);
  }
});

test('a mandatory thinking model keeps its valid low level and a smaller configured ceiling', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t, { maxOutputTokens: 1024, thinkingFormat: 'zai',
    thinkingLevelMap: { off: null, minimal: null, low: 'low' } });
  f.reply((_body, count) => count === 1 ? { respond: reasoningLength } : { text: 'A concise answer.' });
  assert.equal(resultState(await f.handle.submit('Answer in a sentence.').completion), 'completed');
  assert.equal(f.requests.length, 2);
  for (const row of f.requests) {
    assert.equal(row.thinking.type, 'enabled');
    assert.equal(row.max_tokens ?? row.max_completion_tokens, 1024);
  }
  assert.equal(f.requests[1].reasoning_effort, 'low');
  assert.equal(f.handle.snapshot().thinking.level, 'medium');
});

test('a GLM drawing follow-up retains the configured budget when it must keep thinking', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t, { id: 'glm-5.3', thinkingFormat: 'zai', maxOutputTokens: 8192 });
  const drawing = name => ({ tool: 'write', args: { path: name,
    content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="6"/></svg>' } });
  f.reply((_body, count) => count === 1 ? drawing('小猫.svg') : { text: '[小猫.svg](小猫.svg)' });
  assert.equal(resultState(await f.handle.submit('画一只小猫').completion), 'completed');
  const prior = fs.readFileSync(path.join(f.cwd, '小猫.svg'));
  f.reply((body, count) => {
    if (count === 3 || (body.max_tokens ?? body.max_completion_tokens) < 4096) return { respond: reasoningLength };
    return count === 4 ? drawing('小狗.svg') : { text: '[小狗.svg](小狗.svg)' };
  });
  const next = await f.handle.submit('画一只小狗').completion;
  assert.equal(resultState(next), 'completed', next.reason);
  assert.equal(f.requests.length, 5);
  const recovery = f.requests[3];
  assert.equal(recovery.max_tokens ?? recovery.max_completion_tokens, 8192);
  assert.equal(recovery.thinking.type, 'enabled');
  assert.equal(recovery.reasoning_effort, 'low');
  assert.deepEqual(fs.readFileSync(path.join(f.cwd, '小猫.svg')), prior);
  assert.ok(fs.existsSync(path.join(f.cwd, '小狗.svg')));
});

test('a GLM follow-up continues after a new tool result without repeating the tool or increasing its budget', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t, { id: 'glm-5.3', thinkingFormat: 'zai', maxOutputTokens: 8192 });
  f.reply((body, count) => {
    if (count === 1 || count === 3) return { respond: reasoningLength };
    if (count === 2) return { tool: 'web_search', args: { query: 'use this result once' } };
    return { text: 'The requested summary is complete.' };
  });
  const result = await f.handle.submit('Research the example and summarize the result.').completion;
  assert.equal(resultState(result), 'completed', result.reason);
  assert.equal(f.requests.length, 4);
  assert.deepEqual(f.requests.slice(1).map(body => [body.reasoning_effort, body.max_tokens ?? body.max_completion_tokens]),
    [['low', 8192], ['low', 8192], ['low', 8192]]);
  const final = f.requests.at(-1).messages;
  assert.equal(final.filter(message => message.role === 'tool').length, 1);
  assert.doesNotMatch(JSON.stringify(final), /Preserved reasoning checkpoint/);
  assert.equal(fs.readFileSync(f.executed, 'utf8'), 'use this result once\n');
  assert.equal(resultState(await f.handle.submit('Next ordinary turn.').completion), 'completed');
  assert.equal(f.requests.at(-1).reasoning_effort, f.requests[0].reasoning_effort);
});

for (const changed of [false, true]) {
  test('GLM recovery after rereading the same file requires a changed result: ' + changed, { timeout: 30000 }, async t => {
    const f = await nativeFixture(t, { id: 'glm-5.3', thinkingFormat: 'zai', maxOutputTokens: 8192 });
    const filename = path.join(f.cwd, 'source.md');
    fs.writeFileSync(filename, 'First verified source.');
    f.reply((_body, count) => {
      if (count === 1 || count === 3) {
        if (changed && count === 3) fs.writeFileSync(filename, 'Updated verified source.');
        return { tool: 'read', args: { path: 'source.md' } };
      }
      if (count === 2 || count === 4) return { respond: reasoningLength };
      return { text: 'Finished using the updated source.' };
    });
    const result = await f.handle.submit('Read source.md and summarize it.').completion;
    assert.equal(f.requests.length, changed ? 5 : 4);
    const reads = f.handle.snapshot().tools.filter(tool => tool.name === 'read');
    assert.equal(reads.length, 2);
    assert.notEqual(reads[0].id, reads[1].id);
    if (changed) assert.equal(resultState(result), 'completed');
    else {
      assert.equal(result.failureKind, 'output-incomplete');
      assert.equal(f.handle.snapshot().completion.incompleteReason, 'reasoning-limit');
    }
  });
}

test('Pi scopes the literal starter to the plan and restores its clarification chain across reopen', { timeout: 30000 }, async t => {
  const f = await nativeFixture(t);
  const sample = '<style>main{display:grid;';
  for (const [text, reply, expected] of [
    ['你好', '你好！', false],
    ['做一个室内设计的平面图', '你希望哪种户型？\nA. 两室\nB. 三室', true],
    ['A', '请选择装修风格。\nA. 简约\nB. 复古', true],
    ['随便吧', '好的。', true],
    ['解释一下什么是网格', '网格可以用于布局。', false],
  ]) {
    if (text === '随便吧') { f.handle.close(); await f.open(); }
    f.reply(() => ({ text: reply }));
    assert.equal(resultState(await f.handle.submit(text).completion), 'completed');
    const wire = f.requests.at(-1).messages;
    assert.equal(wire.filter(m => m.role === 'system').some(m => JSON.stringify(m.content).includes(sample)), expected, text);
    assert.doesNotMatch(JSON.stringify(wire.at(-1).content), /grid-template-columns/);
  }
});
