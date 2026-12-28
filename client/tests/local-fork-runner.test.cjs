'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createRunnerRuntimeAdapter, runnerRefForDispatch, getRunnerSessionDetails } = require('../main/agent-runtime/runner-adapter');
const catalog = require('../main/agent-runtime/runtime-catalog');
const native = require('../main/agent-runtime/native-model-catalog');
const { observe } = require('../main/conversation/local-fork-learning.cjs');
const { runnerReference } = require('../main/conversation/local-fork-recall.cjs');
const statement = '个人约定：南区仓库收货窗口是周二上午。';
const query = '南区仓库收货窗口';

test('Runner skips unsafe, duplicate, unverifiable and over-budget references', async () => {
  const state = { messages: [], contextWindow: 4096, model: { maxTokens: 512 } };
  const request = (resolve, text = query, prompt = text, context = []) =>
    runnerReference(resolve, state, { text, options: {} }, prompt, context);
  let calls = 0;
  const lookup = () => { calls++; return [{ text: statement }]; };
  for (const text of ['继续', '不要查南区仓库收货窗口', 'password=plain_secret_value']) {
    assert.equal(await request(lookup, text), '');
  }
  assert.equal(await request(lookup, query, 'different turn'), '');
  assert.equal(await request(lookup, query, query, ['a'.repeat(1800)]), '');
  assert.equal(calls, 0);
  assert.equal(await request(lookup, query, query, [statement]), '');
  assert.equal(await request(() => [{ text: statement, incomplete: true }]), '');
  assert.equal(await request(() => { throw Error('scope changed'); }), '');
  assert.equal(await request(() => new Promise(() => {})), '');
  assert.ok((await request(lookup)).includes(statement));
});

for (const runtimeSpec of catalog.runnerRuntimes()) test(runtimeSpec.id + ' uses scoped recall for dispatch and comment', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'local-recall-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }));
  t.mock.method(native, 'list', () => ({ models: [{ id: 'sample' }] }));
  const calls = [], writes = [], seen = [];
  const { id, accessControl } = runtimeSpec;
  const adapter = createRunnerRuntimeAdapter({ runtimeSpec, runnerRuntime: { async rpc(op, input) {
    if (op === 'runtime.detect') return { ok: true, data: { installed: true, state: 'ready',
      accessControl: { ...accessControl, nativePermissionConfig: true } } };
    if (op === 'job.dispatch' || op === 'job.comment') {
      calls.push(input);
      return { ok: true, data: { ok: true, ref: input.ref || runnerRefForDispatch(input.dispatchId) } };
    }
    if (op === 'job.session') return { ok: true, data: { status: 'done', round: calls.length,
      items: [{ seq: calls.length, kind: 'say', text: 'Completed check ' + calls.length }] } };
    if (op === 'job.stop') return { ok: true, data: { ok: true } };
    throw Error(op);
  } }, modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'sample', name: 'sample',
    key: 'test', baseUrl: 'http://example.invalid/v1' } }) } });
  const session = await adapter.createSession({ runtimeId: 'test', identity: { clientId: 'test' },
    native: { runner: { openOptions: { ref: 'test-' + id, cwd, modelName: 'sample',
      ...(accessControl?.modes?.length === 1 && accessControl.modes[0] === 'full'
        ? { accessPolicy: require('../main/access-control/policy').create('full', cwd) } : {}),
      recallPersonal: async (text, history) => {
        seen.push(history.findLast(row => row.role === 'user')?.text);
        return [{ text: statement }];
      },
    } } } });
  t.after(() => session.dispose());
  const handle = getRunnerSessionDetails(session).handle;
  observe(handle, row => writes.push(row), []);
  for (const text of [query, query + '是哪天']) {
    const result = await session.send({ text }).completion;
    assert.equal(result.ok, true, result.reason);
  }
  assert.deepEqual(writes.map(row => row.goal), [query, query + '是哪天']);
  assert.equal(calls[0].ctx.conversationUserText, query);
  assert.equal(calls[1].text, query + '是哪天');
  assert.deepEqual(seen, [undefined, query]);
  for (const prompt of [calls[0].task.note, calls[1].promptText]) assert.equal(prompt.split(statement).length, 2);
  assert.ok(!JSON.stringify(handle.snapshot().messages).includes(statement));
});
