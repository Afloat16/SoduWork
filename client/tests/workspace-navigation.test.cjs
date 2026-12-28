'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { create } = require('../main/workspace-state.cjs');

function setup() {
  let owner = 'account-a', scope = 'scope-a';
  const state = create({ ownerOf: () => owner });
  const shell = { active: 'create', activeChatId: 'chat-one' };
  const scroll = { scrollTop: 330, scrollHeight: 1200, clientHeight: 400,
    __soduworkScrollFollow: { follow: false } };
  const events = new Map(), frames = [];
  const global = { window: null, __deskPanel: 'workspace', setTimeout, clearTimeout,
    addEventListener: (name, fn) => events.set(name, fn), requestAnimationFrame: fn => frames.push(fn),
    SoduWorkAPI: { taskStorageKey: () => scope }, WorkspaceShell: shell,
    NativeChat: { hasSession: () => true, sessionInfo: () => ({ sessionId: shell.activeChatId }) },
    document: { getElementById: id => id === 'composePanel' ? { dataset: { stage: 'chat' } } :
      id === 'nchatScroll' ? scroll : null, addEventListener() {} },
    soduWorkAPI: { workspaceContext: async () => state.context(),
      resetWorkspaceState: async () => { state.reset(); return state.context(); },
      reportWorkspaceView: row => state.set(row) },
  };
  global.window = global;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../components/workspace/workspace-navigation.js'), 'utf8'), global);
  const navigation = global.WorkspaceNavigation;
  return { global, state, navigation, shell, scroll, frames, events,
    bindRenderer: () => { scope = 'scope-bound'; events.get('soduwork-device-auth')?.(); },
    switchOwner: value => { owner = value; scope = 'scope-' + value; } };
}

test('application history navigation leaves the main page, draft and attachment untouched', async () => {
  const f = setup(), opens = [], navigated = [];
  f.shell.active = 'skills';
  f.global.soduWorkAPI.conversationSession = { openApplication: async id => {
    navigated.push(id); return { ok: true, handled: id === 'app-chat' };
  } };
  await f.navigation.record('skills');
  assert.equal(await f.navigation.open('create', { chatId: 'app-chat', taskSession: true }, (...args) => opens.push(args)), true);
  assert.deepEqual(opens, []); assert.equal(f.state.resolve({ panel: 'workspace' }).view, 'skills');
  await f.navigation.open('create', { chatId: 'ordinary-chat' }, (...args) => opens.push(args));
  assert.equal(opens.length, 1); assert.equal(opens[0][1].chatId, 'ordinary-chat');
  assert.deepEqual(navigated, ['app-chat', 'ordinary-chat']);
  await f.navigation.open('create', { chatId: 'app-chat', taskSession: true, taskId: 'bound-task' }, (...args) => opens.push(args));
  assert.equal(opens.length, 2); assert.equal(navigated.length, 2, 'explicit requirement navigation keeps its binding flow');
});

test('denied or stale application navigation never opens an empty main chat or overrides a later page', async () => {
  const f = setup(), opens = [], errors = [];
  f.global.petSay = reason => errors.push(reason);
  let resolve;
  f.global.soduWorkAPI.conversationSession = { openApplication: () => new Promise(done => { resolve = done; }) };
  const pending = f.navigation.open('create', { chatId: 'app-chat' }, (...args) => opens.push(args));
  f.navigation.open('skills', {}, (...args) => opens.push(args));
  resolve({ ok: true, handled: false });
  assert.equal(await pending, false); assert.deepEqual(opens.map(row => row[0]), ['skills']);
  f.global.soduWorkAPI.conversationSession.openApplication = async () => ({ ok: false, reason: 'App unavailable' });
  assert.equal(await f.navigation.open('create', { chatId: 'app-chat' }, (...args) => opens.push(args)), false);
  assert.deepEqual(errors, ['App unavailable']); assert.equal(opens.length, 1);
});

test('conversation snapshots contain identity, chat id and reading position, never messages', async () => {
  const { state, navigation } = setup();
  await navigation.record('create');
  const route = JSON.parse(state.resolve({ panel: 'workspace' }).workspaceRestore);
  assert.equal(route.chatId, 'chat-one');
  assert.deepEqual(route.reading, { top: 330, follow: false });
  assert.equal(route.owner, 'account-a');
  assert.equal(route.messages, undefined);
});

test('initial renderer identity binding does not strand restoration or later page snapshots', async () => {
  const { state, navigation, shell, scroll, frames, bindRenderer } = setup();
  await navigation.record('create');
  const saved = state.resolve({ panel: 'workspace' });
  scroll.scrollTop = 0;
  const opened = await navigation.open('create', saved, () => { bindRenderer(); return true; });
  while (frames.length) frames.shift()();
  assert.equal(opened, true);
  assert.equal(scroll.scrollTop, 330);
  shell.active = 'skills';
  assert.equal(await navigation.record('skills'), true);
  assert.equal(state.resolve({ panel: 'workspace' }).view, 'skills');
});

test('changing a selected chat updates the restore target; utility pages have no chat target', async () => {
  const { state, navigation, shell } = setup();
  await navigation.record('create');
  shell.activeChatId = 'chat-two';
  await navigation.chatChanged('chat-two');
  assert.equal(state.resolve({ panel: 'workspace' }).chatId, 'chat-two');
  shell.active = 'schedules';
  await navigation.record('schedules');
  assert.equal(state.resolve({ panel: 'workspace' }).view, 'schedules');
  assert.equal(state.resolve({ panel: 'workspace' }).chatId, undefined);
});

test('restoration reopens the same chat and handle with no first message and restores scroll following', async () => {
  const { global, state, navigation, shell, scroll, frames } = setup();
  global.NativeChat.sessionInfo = () => ({ sessionId: shell.activeChatId, ref: 'live-ref-1' });
  await navigation.record('create');
  const saved = state.resolve({ panel: 'workspace' });
  scroll.scrollTop = 0; scroll.__soduworkScrollFollow.follow = true;
  let input;
  await navigation.open('create', saved, (view, payload) => {
    input = { view, payload }; shell.active = view; shell.activeChatId = payload.chatId;
    return true;
  });
  while (frames.length) frames.shift()();
  assert.equal(input.payload.chatId, 'chat-one');
  assert.equal(input.payload.restoreRef, 'live-ref-1');
  assert.equal(input.payload.newSession, undefined);
  assert.equal(input.payload.prefill, undefined);
  assert.equal(input.payload.workspaceRestore, undefined);
  assert.equal(scroll.scrollTop, 330);
  assert.equal(scroll.__soduworkScrollFollow.follow, false);
  let explicit;
  await navigation.open('create', { chatId: 'chat-one' }, (_key, payload) => { explicit = payload; });
  assert.equal(explicit.restoreRef, undefined);
});

for (const failure of ['failed page', 'rejected read']) {
  test('a ' + failure + ' keeps the workspace bookmark through layout and close', async () => {
    const { global, state, navigation, scroll, events } = setup();
    let anchor = 104;
    global.NativeChat.readingPosition = () => ({ top: scroll.scrollTop, follow: false, anchor: { index: anchor, offset: 5 } });
    await navigation.record('create');
    const saved = state.resolve({ panel: 'workspace' });
    global.NativeChat.restoreReadingPosition = async () => {
      anchor = 142;
      if (failure === 'rejected read') throw Error('history unavailable');
      return false;
    };
    assert.equal(await navigation.open('create', saved, () => true), true);
    await navigation.record('create');
    events.get('beforeunload')();
    assert.equal(state.resolve({ panel: 'workspace' }).reading.anchor.index, 104);

    scroll.__soduworkScrollFollow.interaction = 1;
    assert.equal(await navigation.record('create'), false);
    assert.equal(state.resolve({ panel: 'workspace' }).reading.anchor.index, 104);

    scroll.__soduworkScrollFollow.interaction++;
    scroll.__soduworkScrollFollow.intentUntil = Date.now() + 600;
    scroll.scrollTop += 80;
    anchor = 143;
    assert.equal(await navigation.record('create'), true);
    assert.equal(state.resolve({ panel: 'workspace' }).reading.anchor.index, 143);
  });
}

test('a partial seek and a blank-margin click do not replace the saved bookmark', async () => {
  const { global, state, navigation, scroll, events } = setup();
  const follow = scroll.__soduworkScrollFollow;
  let anchor = 104;
  global.NativeChat.readingPosition = () => ({ top: scroll.scrollTop, follow: false, anchor: { index: anchor, offset: 5 } });
  await navigation.record('create');
  const saved = state.resolve({ panel: 'workspace' });
  global.NativeChat.restoreReadingPosition = async () => {
    scroll.scrollTop += 220;
    anchor = 142;
    follow.interaction = 1; // Blank-margin pointerdown interrupted the seek.
    return false;
  };
  assert.equal(await navigation.open('create', saved, () => true), true);
  assert.equal(state.resolve({ panel: 'workspace' }).reading.anchor.index, 104);

  scroll.scrollTop += 40;
  follow.interaction++; // A click after a further layout adjustment.
  events.get('beforeunload')();
  assert.equal(state.resolve({ panel: 'workspace' }).reading.anchor.index, 104);

  follow.interaction++;
  follow.intentUntil = Date.now() + 600;
  scroll.scrollTop += 80;
  anchor = 145;
  assert.equal(await navigation.record('create'), true);
  assert.equal(state.resolve({ panel: 'workspace' }).reading.anchor.index, 145);
});

test('a successful seek saves the restored workspace reading position', async () => {
  const { global, state, navigation } = setup();
  let messageStart = 103;
  global.NativeChat.readingPosition = () => ({ top: 330, follow: false, messageStart, anchor: { index: 104, offset: 5 } });
  await navigation.record('create');
  const saved = state.resolve({ panel: 'workspace' });
  global.NativeChat.restoreReadingPosition = async () => { messageStart = 80; return true; };
  assert.equal(await navigation.open('create', saved, () => true), true);
  assert.equal(state.resolve({ panel: 'workspace' }).reading.messageStart, 80);
});

for (const failure of ['failed page', 'rejected read']) {
  test('a ' + failure + ' keeps the workspace bookmark through layout and close', async () => {
    const { global, state, navigation, scroll, events } = setup();
    let anchor = 104;
    global.NativeChat.readingPosition = () => ({ top: scroll.scrollTop, follow: false, anchor: { index: anchor, offset: 5 } });
    await navigation.record('create');
    const saved = state.resolve({ panel: 'workspace' });
    global.NativeChat.restoreReadingPosition = async () => {
      anchor = 142;
      if (failure === 'rejected read') throw Error('history unavailable');
      return false;
    };
    assert.equal(await navigation.open('create', saved, () => true), true);
    await navigation.record('create');
    events.get('beforeunload')();
    assert.equal(state.resolve({ panel: 'workspace' }).reading.anchor.index, 104);

    scroll.__soduworkScrollFollow.interaction = 1;
    assert.equal(await navigation.record('create'), false);
    assert.equal(state.resolve({ panel: 'workspace' }).reading.anchor.index, 104);

    scroll.__soduworkScrollFollow.interaction++;
    scroll.__soduworkScrollFollow.intentUntil = Date.now() + 600;
    scroll.scrollTop += 80;
    anchor = 143;
    assert.equal(await navigation.record('create'), true);
    assert.equal(state.resolve({ panel: 'workspace' }).reading.anchor.index, 143);
  });
}

test('a partial seek and a blank-margin click do not replace the saved bookmark', async () => {
  const { global, state, navigation, scroll, events } = setup();
  const follow = scroll.__soduworkScrollFollow;
  let anchor = 104;
  global.NativeChat.readingPosition = () => ({ top: scroll.scrollTop, follow: false, anchor: { index: anchor, offset: 5 } });
  await navigation.record('create');
  const saved = state.resolve({ panel: 'workspace' });
  global.NativeChat.restoreReadingPosition = async () => {
    scroll.scrollTop += 220;
    anchor = 142;
    follow.interaction = 1; // Blank-margin pointerdown interrupted the seek.
    return false;
  };
  assert.equal(await navigation.open('create', saved, () => true), true);
  assert.equal(state.resolve({ panel: 'workspace' }).reading.anchor.index, 104);

  scroll.scrollTop += 40;
  follow.interaction++; // A click after a further layout adjustment.
  events.get('beforeunload')();
  assert.equal(state.resolve({ panel: 'workspace' }).reading.anchor.index, 104);

  follow.interaction++;
  follow.intentUntil = Date.now() + 600;
  scroll.scrollTop += 80;
  anchor = 145;
  assert.equal(await navigation.record('create'), true);
  assert.equal(state.resolve({ panel: 'workspace' }).reading.anchor.index, 145);
});

test('a successful seek saves the restored workspace reading position', async () => {
  const { global, state, navigation } = setup();
  let messageStart = 103;
  global.NativeChat.readingPosition = () => ({ top: 330, follow: false, messageStart, anchor: { index: 104, offset: 5 } });
  await navigation.record('create');
  const saved = state.resolve({ panel: 'workspace' });
  global.NativeChat.restoreReadingPosition = async () => { messageStart = 80; return true; };
  assert.equal(await navigation.open('create', saved, () => true), true);
  assert.equal(state.resolve({ panel: 'workspace' }).reading.messageStart, 80);
});

test('switching pages while restoration is opening prevents a late scroll or navigation overwrite', async () => {
  const { state, navigation, shell, scroll, frames } = setup();
  await navigation.record('create');
  const saved = state.resolve({ panel: 'workspace' });
  let finish;
  const pending = navigation.open('create', saved, () => new Promise(resolve => { finish = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  await navigation.open('skills', {}, view => { shell.active = view; return true; });
  finish(true); await pending;
  while (frames.length) frames.shift()();
  assert.equal(state.resolve({ panel: 'workspace' }).view, 'skills');
  assert.equal(scroll.scrollTop, 330);
});

test('a saved private conversation is not opened after the account changes', async () => {
  const { state, navigation, shell, switchOwner } = setup();
  await navigation.record('create');
  const saved = state.resolve({ panel: 'workspace' });
  switchOwner('account-b');
  let input;
  await navigation.open('create', saved, (view, payload) => {
    input = { view, payload }; shell.active = view; shell.activeChatId = ''; return true;
  });
  assert.equal(input.view, 'create');
  assert.equal(input.payload.chatId, undefined);
  assert.equal(input.payload.newSession, true);
});

test('a deleted conversation returns to home without creating an execution', async () => {
  const { state, navigation, shell } = setup();
  await navigation.record('create');
  const saved = state.resolve({ panel: 'workspace' });
  const destinations = [];
  await navigation.open('create', saved, (view, payload) => {
    destinations.push(payload.chatId || 'home');
    shell.active = view; shell.activeChatId = payload.chatId || '';
    return !payload.chatId;
  });
  assert.deepEqual(destinations, ['chat-one', 'home']);
  assert.equal(state.resolve({ panel: 'workspace' }).chatId, undefined);
});

test('utility openers without a return value still restore their page', async () => {
  const { state, navigation, shell } = setup();
  shell.active = 'schedules';
  await navigation.record('schedules');
  const saved = state.resolve({ panel: 'workspace' });
  const destinations = [];
  await navigation.open('schedules', saved, view => { shell.active = view; destinations.push(view); });
  assert.deepEqual(destinations, ['schedules']);
});

test('a device route selects synchronously and skips application, account and workspace readiness checks', async () => {
  const { global, shell, navigation, state, events, switchOwner } = setup();
  let applicationChecks = 0, contextReads = 0, opens = 0;
  global.soduWorkAPI.conversationSession = {
    readLocalHistory() {}, openApplication() { applicationChecks++; throw Error('unexpected application route'); },
  };
  global.soduWorkAPI.workspaceContext = () => { contextReads++; return new Promise(() => {}); };
  global.NativeChat.sessionInfo = () => ({ sessionId: shell.activeChatId, ref: 'account-handle' });
  shell.isDeviceHistory = id => id === 'device';
  shell.setActiveChat = id => { shell.activeChatId = id; };
  const opener = (view, payload) => {
    opens++;
    assert.equal(shell.activeChatId, 'device');
    assert.equal(payload.applicationRoute.deviceHistory, true);
    assert.equal(navigation.consumeApplicationRoute(payload.applicationRoute, 'device'), true);
    assert.equal(navigation.consumeApplicationRoute(payload.applicationRoute, 'device'), false);
    assert.equal(payload.restoreRef, undefined);
    return true;
  };
  const open = navigation.open('create', { chatId: 'device', taskSession: true }, opener);
  assert.equal(opens, 1);
  assert.equal(await open, true);
  switchOwner('');
  events.get('soduwork-data-scope-changed')();
  const saved = state.resolve({ panel: 'workspace' });
  assert.equal(saved.chatId, 'device');
  assert.equal(saved.restoreRef, undefined);
  assert.equal(saved.deviceHistory, true);
  shell.isDeviceHistory = () => false; // The re-opened window's catalog is still loading.
  switchOwner('another');
  const restore = navigation.open('create', saved, opener);
  assert.equal(opens, 2);
  assert.equal(await restore, true);
  assert.equal(contextReads, 0);
  assert.equal(applicationChecks, 0);
});

test('a device restore survives account binding but cannot override the next click, prefetch or reveal a stale page', async () => {
  const { global, state, navigation, shell, switchOwner, events } = setup();
  const opened = [], prefetched = [];
  global.soduWorkAPI.conversationSession = { readLocalHistory() {} };
  shell.isDeviceHistory = () => true;
  shell.setActiveChat = id => { shell.activeChatId = id; };
  shell.prefetchLocalHistory = id => prefetched.push(id);
  await navigation.record('create');
  const saved = state.resolve({ panel: 'workspace' });
  let finish;
  const initial = navigation.open('create', saved, (_view, payload) => {
    opened.push(payload.chatId);
    return new Promise(resolve => { finish = resolve; });
  });
  const generation = navigation.generation;
  switchOwner('B'); events.get('soduwork-data-scope-changed')();
  assert.equal(navigation.generation, generation);
  await navigation.open('create', { chatId: 'next' }, (_view, payload) => { opened.push(payload.chatId); return true; });
  finish(false); await initial;
  assert.deepEqual(opened, ['chat-one', 'next']);
  assert.deepEqual(prefetched, ['next']);
  assert.equal(state.resolve().chatId, 'next');
  global.history = { replaceState(value) { this.state = value; } };
  global.performance = { getEntriesByType: () => [{ type: 'reload' }] };
  events.get('beforeunload')();
  assert.equal(navigation.reloadDestination().chatId, 'next');
  global.performance = { getEntriesByType: () => [{ type: 'navigate' }] };
  assert.equal(navigation.reloadDestination(), null);
});

test('login blocks navigation to local and remote sessions until sign-in completes', async () => {
  const { global, navigation } = setup();
  let pending = true;
  global.document.documentElement = { classList: { contains: name => pending && name === 'soduwork-auth-pending' } };
  global.soduWorkAPI.conversationSession = { readLocalHistory() {}, openApplication: () => assert.fail('remote routing') };
  const denied = () => assert.fail('unexpected navigation under login overlay');
  assert.equal(navigation.open('create', { chatId: 'cloud' }, denied), false);
  assert.equal(navigation.open('create', { chatId: 'older', deviceHistory: true, taskId: 'task' }, denied), false);
  assert.equal(navigation.open('settings', {}, denied), false);
  assert.equal(navigation.open('create', { chatId: 'older', deviceHistory: true }, denied), false);
  pending = false;
  assert.equal(navigation.open('create', { chatId: 'older', deviceHistory: true }, (_, input) => {
    assert.equal(input.applicationRoute.deviceHistory, true);
    return true;
  }), true);
});

test('a login reload keeps the device bookmark during a pending or failed seek until the user scrolls', async () => {
  const { global, navigation, shell, state, scroll, events } = setup();
  global.soduWorkAPI.conversationSession = { readLocalHistory() {} };
  global.history = { replaceState(value) { this.state = value; } };
  global.performance = { getEntriesByType: () => [{ type: 'reload' }] };
  shell.isDeviceHistory = id => id === 'chat-one';
  await navigation.record('create');
  const saved = state.resolve();
  let finish;
  global.NativeChat.restoreReadingPosition = () => new Promise(resolve => { finish = resolve; });
  scroll.scrollTop = 80;
  const restoring = navigation.open('create', saved, () => true);
  await new Promise(setImmediate);
  const reloadTop = () => {
    events.get('beforeunload')();
    return navigation.reloadDestination().workspaceRestore.reading.top;
  };
  assert.equal(reloadTop(), 330);
  finish(false);
  await restoring;
  assert.equal(reloadTop(), 330);
  scroll.scrollTop = 100;
  Object.assign(scroll.__soduworkScrollFollow, { interaction: 1, intentUntil: Date.now() + 600 });
  assert.equal(reloadTop(), 100);
  await navigation.open('settings', {}, () => true);
  events.get('beforeunload')();
  assert.equal(navigation.reloadDestination(), null);
});
