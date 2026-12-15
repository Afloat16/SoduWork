'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const models = require('../main/local-model-store.cjs');
const config = require('../main/pi-session/model-config');
const resumedPi = require('../e2e/fixtures/resumed-pi.cjs');

function reasoningLimit(response) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [delta, finish_reason] of [[{ role: 'assistant', reasoning_content: 'Synthetic checkpoint.' }, null], [{}, 'length']]) {
    response.write('data: ' + JSON.stringify({ id: 'synthetic-limit', object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
  }
  response.end('data: [DONE]\n\n');
}

for (const [provider, expected] of [['deepseek', { thinking: { type: 'disabled' } }], ['qwen', { enable_thinking: false }]]) {
  test('local Pi keeps ' + provider + ' thinking disabled for an aliased model across tool results and recovery', { timeout: 45000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-local-reasoning-'));
    let fixture;
    t.after(async () => { await fixture?.close(); await fs.rm(root, { recursive: true, force: true }); });
    const ref = 'local:model-' + 'e'.repeat(32), name = 'private-alias';
    t.mock.method(models, 'resolve', () => ({ id: ref, modelRef: ref, runtimeId: ref, name, provider,
      config: { thinkingMode: 'none' }, ctxWindow: 96000, baseUrl: 'http://127.0.0.1', key: '', localOnly: true }));
    const selected = await config.fetchModel({}, ref, 1000, () => assert.fail('No model lookup over the network'), true, 'pi', { allowLocal: true });
    assert.equal(selected.ok, true, selected.reason);
    assert.equal(selected.model.reasoning, false);
    const modelOptions = { ...selected.model, maxOutputTokens: 4096 };
    delete modelOptions.baseUrl; // The fixture starts a local HTTP listener and supplies its own address.
    fixture = await resumedPi.create(root, { signal: t.signal, modelOptions });
    fixture.reply((_body, attempt) => {
      if (attempt === 1) return { tool: 'web_search', args: { query: 'one lookup' } };
      if (attempt === 2) return { respond: reasoningLimit };
      return { text: 'Completed the request.' };
    });
    const chat = await fixture.open({ thinkingLevel: 'off' });
    const result = await chat.submit('Finish the isolated request.').completion;
    assert.equal(result.snapshot.completion.reason, 'stop');
    assert.equal(fixture.requests.length, 3);
    assert.equal(fixture.requests[1].messages.at(-1).role, 'tool');
    assert.equal(fixture.requests[2].messages.at(-1).role, 'user');
    for (const body of fixture.requests) {
      assert.equal(body.model, name);
      assert.deepEqual(Object.fromEntries(Object.entries(body).filter(([key]) =>
        ['thinking', 'enable_thinking', 'reasoning_effort'].includes(key))), expected);
    }
  });
}
