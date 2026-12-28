'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { sourcesFor, ended, idle } = require('../main/conversation/retired-pi-continuation.cjs');
const { unresolvedTools } = require('../main/conversation/tool-terminal-receipts.cjs');

const user = { role: 'user', content: 'Check the deployment' };
const call = { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'call', name: 'bash' }] };
const answer = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Check the deployment status.' }] };
function entries(cwd, messages = [user, call, answer]) {
  return [{ type: 'session', version: 3, id: 'origin', cwd }, ...messages.map((message, index) => ({
    type: 'message', id: 'm' + index, parentId: index ? 'm' + (index - 1) : null, message }))];
}

test('only the same native user turn on the same branch can retire an unresolved Pi declaration', () => {
  const closed = entries('/project');
  assert.equal(ended(closed, ['call']), true);
  assert.equal(ended(entries('/project', [user, call]), ['call']), false);
  assert.equal(ended(entries('/project', [user, call, user, answer]), ['call']), false);
  assert.equal(ended(entries('/project', [user, call, answer, user]), ['call']), false);
  assert.equal(ended(entries('/project', [user, call, answer, call, answer]), ['call']), false);
  assert.equal(ended(entries('/project', [user, call, { ...answer, stopReason: 'aborted' }]), ['call']), false);
  assert.equal(ended(entries('/project', [user, call, { ...answer, model: 'task-executor' }]), ['call']), false);
  assert.equal(ended(entries('/project', [user, call, answer, { role: 'toolResult', toolCallId: 'call' }]), ['call']), false);
  assert.equal(ended([...closed.slice(0, -1), { ...closed.at(-1), parentId: 'm0' }], ['call']), false);
  const stopRequest = { type: 'custom', customType: 'soduwork.turn.outcome', id: 'stop', parentId: 'm1', data: { kind: 'stopped' } };
  assert.equal(ended([...closed.slice(0, -1), stopRequest], ['call']), false);
  const taskEvent = (id, parentId, type) => ({ type: 'custom', id, parentId, customType: 'soduwork.task.tool',
    data: { event: { type, toolCallId: 'unrelated' } } });
  const started = taskEvent('task-start', 'm2', 'tool_execution_start');
  assert.equal(ended([...closed, started], ['call']), false);
  assert.equal(ended([...closed, started, taskEvent('task-end', 'task-start', 'tool_execution_end')], ['call']), true);
});

test('bind each unresolved tool to a verified archive, including a frozen prefix on later opens', () => {
  const revision = 'a'.repeat(64);
  const expected = [{ id: 'origin', adapterId: 'pi', revision, callIds: ['call'] }];
  const row = { id: 'origin', adapterId: 'pi' };
  const snapshot = { tools: [{ id: 'origin:call', state: 'unknown', name: 'bash' }] };
  const data = { snapshot, coverage: { complete: true, sources: [{ id: 'origin', adapterId: 'pi', revision }],
    unresolvedTools: unresolvedTools(snapshot) } };
  assert.deepEqual(sourcesFor(null, data, row), expected);
  const record = { segments: [], active: { sessionId: 'new', adapterId: 'pi' }, historyRecovery: { retiredPiSources: expected } };
  const reopened = { ...data, coverage: { ...data.coverage, sources: [{ id: 'new', adapterId: 'pi', revision: 'b'.repeat(64) }] } };
  assert.deepEqual(sourcesFor(record, reopened, row), expected);
  assert.equal(sourcesFor(record, { ...reopened, pendingUserTail: { text: 'old request' } }, row), null);
  assert.equal(sourcesFor(record, { ...reopened, unconfirmedUserTail: { text: 'old request' } }, row), null);
  assert.equal(sourcesFor(null, reopened, row), null);
  const ambiguous = { tools: [{ id: 'origin:duplicate', callId: 'call', state: 'unknown' }] };
  assert.equal(sourcesFor(record, { ...reopened, snapshot: ambiguous, coverage: {
    ...reopened.coverage, unresolvedTools: unresolvedTools(ambiguous) } }, row), null);
});

test('recheck native digest, workspace and execution state before retiring a Pi source', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-pi-continuation-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const dir = path.join(cwd, 'pi-agent');
  await fs.mkdir(dir);
  const file = path.join(dir, 'origin.jsonl');
  const bytes = entries(cwd).map(value => JSON.stringify(value)).join('\n') + '\n';
  await fs.writeFile(file, bytes);
  const revision = crypto.createHash('sha256').update(bytes).digest('hex');
  const input = { app: { getPath: () => cwd }, row: { id: 'origin', cwd }, record: null,
    sources: [{ id: 'origin', adapterId: 'pi', revision, callIds: ['call'] }], guard() {},
    session: { historyEntry: async () => ({ ok: true, entry: { id: 'origin', cwd, path: file } }), historyExecutionsIdle: () => true } };
  assert.equal(await idle(input), true);
  assert.equal(await idle({ ...input, row: { id: 'origin', cwd: dir } }), false);
  let checks = 0;
  assert.equal(await idle({ ...input, session: { ...input.session, historyExecutionsIdle: () => ++checks === 1 } }), false);
  assert.equal(await idle({ ...input, session: { ...input.session, historyExecutionsIdle: undefined } }), false);
  await fs.appendFile(file, '\n');
  assert.equal(await idle(input), false);
  await fs.unlink(file);
  assert.equal(await idle(input), false);
});

test('a later Pi segment cannot retire a changing original archive or bypass a new unfinished turn', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-pi-segments-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const dir = path.join(cwd, 'pi-agent');
  await fs.mkdir(dir);
  const app = { getPath: () => cwd }, row = { id: 'origin', cwd };
  const segments = require('../main/conversation/runtime-segments');
  const origin = path.join(dir, 'origin.jsonl'), active = path.join(dir, 'new.jsonl');
  const encode = values => values.map(value => JSON.stringify(value)).join('\n') + '\n';
  const oldBytes = encode(entries(cwd)), later = entries(cwd, [user, answer]);
  later[0].id = 'new';
  await fs.writeFile(origin, oldBytes);
  await fs.writeFile(active, encode(later));
  const sources = [{ id: 'origin', adapterId: 'pi', revision: crypto.createHash('sha256').update(oldBytes).digest('hex'), callIds: ['call'] }];
  const manifest = { version: 1, id: row.id, cwd, segments: [{ adapterId: 'pi', sessionId: 'origin', started: true }],
    active: { adapterId: 'pi', sessionId: 'new', started: true } };
  await segments.save(app, manifest);
  let changeOriginal = false;
  const session = { historyExecutionsIdle: () => true, async historyEntry(_app, id) {
    if (changeOriginal && id === 'new') await fs.appendFile(origin, '\n');
    return { ok: true, entry: { id, cwd, path: path.join(dir, id + '.jsonl') } };
  } };
  const input = { app, session, row, record: segments.read(app, row.id), sources, guard() {} };
  assert.equal(await idle(input), true);
  changeOriginal = true;
  assert.equal(await idle(input), false);
  changeOriginal = false;
  await fs.writeFile(origin, oldBytes);
  await fs.writeFile(active, encode(later.slice(0, -1)));
  assert.equal(await idle(input), false);
  await segments.save(app, { ...manifest, active: { adapterId: 'codex', sessionId: 'new', started: true } });
  assert.equal(await idle({ ...input, record: segments.read(app, row.id) }), false);
});

test('a previous desktop must leave an unambiguous final batch of Pi calls without receipts', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-pi-interrupted-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const dir = path.join(cwd, 'pi-agent'), file = path.join(dir, 'origin.jsonl');
  await fs.mkdir(dir);
  const app = { getPath: () => cwd, hasSingleInstanceLock: () => true };
  const session = { historyEntry: async () => ({ ok: true, entry: { id: 'origin', cwd, path: file } }),
    historyExecutionsIdle: () => true };
  const tool = { type: 'toolCall', id: 'call', name: 'bash', arguments: { command: 'synthetic-command' } };
  const interrupted = { ...call, content: [tool] };
  let startup = Date.now() + 60000;
  t.mock.getter(require('node:perf_hooks').performance, 'timeOrigin', () => startup);
  async function check(messages, alter) {
    const rows = entries(cwd, messages);
    alter?.(rows);
    const bytes = rows.map(value => JSON.stringify(value)).join('\n') + '\n';
    await fs.writeFile(file, bytes);
    const revision = crypto.createHash('sha256').update(bytes).digest('hex');
    return idle({ app, session, row: { id: 'origin', cwd }, record: null, guard() {},
      sources: [{ id: 'origin', adapterId: 'pi', revision, callIds: ['call'] }] });
  }
  const valid = [user, interrupted];
  assert.equal(await check(valid), true);
  const cutoff = { role: 'assistant', stopReason: 'length', content: [{ type: 'thinking', thinking: 'fixture' }] };
  const retry = { role: 'user', content: [{ type: 'text',
    text: require('../main/pi-session/output-continuation').continuationPrompt(1, 'reasoning-limit') }] };
  assert.equal(await check([user, cutoff, retry, interrupted]), true);
  assert.equal(await check([user, cutoff, retry, cutoff, user, interrupted]), true);
  assert.equal(await check([user, { ...cutoff, content: [{ type: 'text', text: 'partial' }] }, retry, interrupted]), true);
  assert.equal(await check(valid, rows => { rows[0].version = 2; }), false);
  assert.equal(await check(valid, rows => { rows.at(-1).parentId = null; }), false);
  assert.equal(await check(valid, rows => { rows.at(-1).id = 'm0'; }), false);
  assert.equal(await check(valid, rows => rows.push({ type: 'custom', id: 'task', parentId: 'm1',
    customType: 'soduwork.task.tool', data: { event: { type: 'tool_execution_start', toolCallId: 'call' } } })), false);
  const previous = { ...call, content: [{ ...tool, id: 'before' }] };
  const receipt = { role: 'toolResult', toolCallId: 'before', toolName: 'bash', content: [] };
  for (const messages of [
    [user, cutoff, interrupted], [user, cutoff, { ...retry, content: '' }, interrupted],
    [user, { ...cutoff, content: [{ ...tool, id: 'cut' }] }, retry, interrupted],
    [user, { ...cutoff, errorMessage: 'error' }, retry, interrupted],
    [user, previous, cutoff, retry, interrupted], [user, interrupted, cutoff, retry, answer],
    [interrupted], [...valid, user], [user, call], [user, { ...interrupted, taskId: 'task' }],
    [user, { ...interrupted, model: 'task-executor' }], [user, { ...interrupted, stopReason: 'aborted' }],
    [user, { ...call, content: [tool, { ...tool, id: 'parallel' }] }],
    [user, { ...call, content: [{ ...tool, toolCallId: 'different' }] }],
    [user, previous, interrupted], [user, previous, { ...receipt, toolName: 'read' }, interrupted],
    [user, previous, receipt, receipt, interrupted], [user, interrupted, { ...receipt, toolCallId: 'call' }, interrupted],
  ]) assert.equal(await check(messages), false, JSON.stringify(messages));

  app.hasSingleInstanceLock = () => false;
  assert.equal(await check(valid), false);
  let locks = 0;
  app.hasSingleInstanceLock = () => ++locks === 1;
  assert.equal(await check(valid), false);
  app.hasSingleInstanceLock = () => true;
  let checks = 0;
  session.historyExecutionsIdle = () => ++checks === 1;
  assert.equal(await check(valid), false);
  session.historyExecutionsIdle = () => true;
  startup = Date.now() - 60000;
  assert.equal(await check(valid), false);
});
