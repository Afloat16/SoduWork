'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {createHarness} = require('./native-composer-harness.cjs');

for (const variant of ['receipt', 'legacy', 'missing']) {
  test('packaged mobile history preserves ' + variant + ' timing after reopening', async t => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-clock-dom-'));
    t.after(() => fs.rmSync(folder, {recursive: true, force: true}));
    const start = Date.parse('2026-11-09T01:00:00Z'), file = path.join(folder, 'history.jsonl');
    const entries = [
      {type: 'message', id: 'q', message: {role: 'user', content: 'request',
        ...(variant === 'legacy' ? {timestamp: new Date(start).toISOString()} : {timestamp: start + 1000, sentAt: start})}},
      {type: 'message', id: 'a', ...(variant === 'legacy' ? {timestamp: new Date(start + 21000).toISOString()} : {}),
        message: {role: 'assistant', content: 'preserved reply', timestamp: start + 1000,
          ...(variant === 'receipt' ? {completedAt: start + 31000} : {})}},
    ];
    const source = entries.map(row => JSON.stringify(row)).join('\n');
    fs.writeFileSync(file, source);
    const page = await require('../../client/main/conversation/native-transcript-pages.cjs').create()(file, {});
    const remote = require('../../client/main/pi-session/local-history-remote.cjs').create({
      app: {}, session: {}, identityOf: async () => require('../../client/tests/helpers/platform-session-fixture.cjs').identity(),
      history: {resolve: async () => ({id: 'native-clock', revision: 1}), read: async () => page},
    });
    const payload = await remote({action: 'read', id: 'native-clock'}, async () => {});
    assert.ok(payload.items.every(row => typeof row.createdAt === 'string'));
    // The Flutter host forwards parsed ISO values as event times. Exercise the
    // generated page and every actual script, rather than importing a renderer.
    const items = payload.items.map(row => ({seq: row.revision, kind: row.role === 'user' ? 'user' : 'say',
      text: row.text, at: row.createdAt || null}));
    for (let opened = 0; opened < 2; opened++) {
      const f = await createHarness(t, {respond(method, args) {
        if (method === 'ready') return {scope: 'fixture:owner', identity: 'fixture:owner:device',
          taskId: 'native-clock', nativeComposer: true, personalConversation: true,
          locale: variant === 'missing' ? 'en-US' : 'zh-CN', executionMode: 'cloud'};
        if (method === 'workflowPoll') return {ok: true, workflow: false, taskId: args.taskId};
        if (method === 'poll') return {ok: true, status: 'idle', personal: true, items, last: items.length,
          canSend: true, canStop: false};
      }});
      await f.until(() => f.doc.querySelector('[data-thinking-elapsed]'));
      const expected = {receipt: '31s', legacy: '21s', missing: 'Not recorded'}[variant];
      assert.equal(f.doc.querySelector('[data-thinking-elapsed]').textContent, expected);
      f.w.Date.now = () => start + 86400000 * (opened + 2);
      await f.w.NativeChat.enter('', 'native-clock', {chatTitle: 'Clock'});
      assert.equal(f.doc.querySelector('[data-thinking-elapsed]').textContent, expected);
      assert.ok(f.doc.querySelector('#nchatList').textContent.includes('preserved reply'));
      assert.equal(f.doc.querySelectorAll('.nturn-summary').length, 0, 'existing mobile presentation remains unchanged');
      assert.deepEqual(f.errors, []);
      assert.ok(!f.calls.some(row => ['send', 'say', 'stop'].includes(row.method)));
    }
    assert.equal(fs.readFileSync(file, 'utf8'), source);
  });
}
