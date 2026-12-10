'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const {makeGlobals, stubGlobals} = require('../../client/tests/fixture/chat-draft-harness.cjs');
const {IDBFactory} = require('fake-indexeddb');
const wait = () => new Promise(resolve => setTimeout(resolve, 20));
test('rework suggestion preserves existing drafts and remains in the original conversation', async () => {
  const f = await boot('hub/account/device');
  await f.enter('chat-a');
  f.g.SoduWorkMobileDrafts.suggest(f.input(), {taskId:'chat-a', suggestedDraft:'repair feedback'});
  f.type(f.input().value);
  assert.equal(f.g.NativeChat.getDraft('chat-a'), 'repair feedback');
  f.type('my edited correction');
  f.g.SoduWorkMobileDrafts.suggest(f.input(), {taskId:'chat-a', suggestedDraft:'new feedback'});
  assert.equal(f.input().value, 'my edited correction');
  await f.enter('chat-b');
  assert.equal(f.input().value, '');
  await f.enter('chat-a');
  assert.equal(f.input().value, 'my edited correction');
  f.g.NativeChat.reset();
});
async function boot(identity, storage, info = {}) {
  const env = makeGlobals(), listeners = new Set();
  const snapshot = canSend => ({messages: [], status: 'idle', execution: {visible: false},
    mobileAccess: {personal: true, canSend}});
  const api = {open: async options => ({ok: true, ref: 'ref-' + options.chatId,
    sessionId: options.chatId, snapshot: snapshot(false)}),
    onEvent(fn) {listeners.add(fn); return () => listeners.delete(fn);},
    snapshot: async () => ({ok: true, snapshot: snapshot(false)}),
    release: async () => ({ok: true}), history: async () => ({ok: true, chats: []})};
  stubGlobals(env.g, {piSession: api});
  if (storage) env.g.localStorage = storage;
  env.g.indexedDB = new IDBFactory();
  env.g.window = env.g;
  for (const [key, value] of Object.entries(env.g)) {
    if (!['require', 'setTimeout', 'clearTimeout'].includes(key)) {
      try {Object.defineProperty(globalThis, key, {value, configurable: true, writable: true});} catch (_) {}
    }
  }
  for (const file of ['client/components/panels/chat-draft-recovery.js',
    'mobile/shared-conversation/draft-store.js', 'mobile/shared-conversation/draft-adapter.js', 'client/components/panels/chat-composer-bindings.js',
    'client/components/panels/chat-session-controller.js', 'client/components/panels/panels-chat.js']) {
    new Function('window', fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8'))(env.g);
  }
  await env.g.SoduWorkMobileDrafts.initialize({identity, ...info});
  return {...env, async enter(id) {await env.g.NativeChat.enter('', id); await wait();},
    input: () => env.document.getElementById('nchatInput'),
    type(text) {const input = env.document.getElementById('nchatInput'); input.value = text;
      input.dispatchEvent(new env.g.Event('input')); env.g.SoduWorkMobileDrafts.flush();},
    async reconnect() {for (const fn of listeners) fn({ref: 'ref-chat-a', kind: 'snapshot', snapshot: snapshot(true)}); await wait();}};
}

test('offline to online snapshots preserve the existing editor and never consume its draft', async () => {
  const f = await boot('hub/account/device');
  await f.enter('chat-a'); f.type('1');
  const input = f.input();
  await f.reconnect();
  assert.equal(f.input(), input);
  assert.equal(f.input().value, '1');
  assert.equal(f.g.NativeChat.getDraft('chat-a'), '1');
  f.g.NativeChat.reset();
});

test('page reload restores drafts by account and conversation; explicit clearing stays cleared', async () => {
  const first = await boot('hub/account/device');
  await first.enter('chat-a'); first.type('1');
  const storage = first.g.localStorage;
  first.g.NativeChat.reset(); first.g.SoduWorkMobileDrafts.flush();
  const other = await boot('hub/other/device', storage);
  await other.enter('chat-a'); assert.equal(other.input().value, ''); other.g.NativeChat.reset();
  const reload = await boot('hub/account/device', storage);
  await reload.enter('chat-a'); assert.equal(reload.input().value, '1');
  await reload.enter('chat-b'); assert.equal(reload.input().value, '');
  await reload.enter('chat-a'); assert.equal(reload.input().value, '1');
  reload.type(''); reload.g.NativeChat.reset(); reload.g.SoduWorkMobileDrafts.flush();
  const cleared = await boot('hub/account/device', storage);
  await cleared.enter('chat-a'); assert.equal(cleared.input().value, ''); cleared.g.NativeChat.reset();
});

test('confirmed new conversation discards only its source draft across frame replacement', async () => {
  const old = await boot('hub/account/device');
  await old.enter('chat-a'); old.type('discard this text and image');
  await old.enter('chat-b'); old.type('keep the unrelated draft');
  old.g.NativeChat.reset(); old.g.SoduWorkMobileDrafts.flush();
  const storage = old.g.localStorage;
  const next = await boot('hub/account/device', storage, {clearNewDraft:true, discardDraftId:'chat-a'});
  next.g.NativeChat.clearDraft('new');
  next.g.NativeChat.reset(); next.g.SoduWorkMobileDrafts.flush();
  const reopened = await boot('hub/account/device', storage);
  await reopened.enter('chat-a'); assert.equal(reopened.input().value, '');
  await reopened.enter('chat-b'); assert.equal(reopened.input().value, 'keep the unrelated draft');
  reopened.g.NativeChat.reset();
});

test('unconfirmed or historical entry cannot discard a conversation draft', async () => {
  for (const info of [{discardDraftId:'chat-a'}, {clearNewDraft:true,taskId:'chat-b',discardDraftId:'chat-a'}]) {
    const old = await boot('hub/account/device');
    await old.enter('chat-a'); old.type('keep this draft');
    old.g.NativeChat.reset(); old.g.SoduWorkMobileDrafts.flush();
    const next = await boot('hub/account/device', old.g.localStorage, info);
    await next.enter('chat-a'); assert.equal(next.input().value, 'keep this draft');
    next.g.NativeChat.reset();
  }
});
