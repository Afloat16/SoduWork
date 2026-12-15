'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const { create } = require('./notice-router.cjs');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture(options = {}) {
  const calls = [];
  function window(name, page) {
    const win = { name, destroyed: false, visible: true, minimized: false, reply: true,
      url: pathToFileURL(path.resolve(__dirname, '..', page)).href,
      isDestroyed() { return this.destroyed; }, isVisible() { return this.visible; }, isMinimized() { return this.minimized; } };
    win.webContents = { mainFrame: {}, isDestroyed: () => win.destroyed, getURL: () => win.url,
      executeJavaScript(script) {
        const match = script.match(/^window\.SoduWorkNotifications\?\.receive\((.*)\) === true$/s);
        assert.ok(match, 'only the existing notification receiver is invoked');
        const [packet, channel] = JSON.parse('[' + match[1] + ']');
        calls.push({ name, packet, channel, script });
        return typeof win.reply === 'function' ? win.reply(script) : win.reply;
      } };
    return win;
  }
  const pet = window('overlay', 'index.html'), workspace = window('workspace', 'desk.html'),
    settings = window('settings', 'desk.html');
  const state = { overlay: pet, works: [workspace, settings], petEnabled: true, petAvailable: true,
    overlayToastAvailable: true, scope: 'account-a' };
  const router = create({ getOverlay: () => state.overlay, getWorkWindows: () => state.works,
    petEnabled: () => state.petEnabled, petAvailable: () => state.petAvailable,
    overlayToastAvailable: () => state.overlayToastAvailable, scopeMatches: scope => scope === state.scope, ...options });
  const event = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  const packet = changes => ({ kind: 'business', scope: state.scope, text: 'A coworker mentioned you', duration: 5000, ...changes });
  return { ...router, calls, state, pet, workspace, settings, event, packet, window,
    send: (changes, source = workspace) => router.present(event(source), packet(changes)) };
}
const turns = () => new Promise(resolve => setImmediate(resolve));

test('presentation diagnostics contain phase names without notice or account data', async () => {
  const stages = [], f = fixture({ observe: stage => stages.push(stage) });
  const privateBody = 'Private coworker content must stay out of logs';
  assert.equal(await f.send({ text: privateBody, scope: 'previous-private-account' }), false);
  f.state.petEnabled = false;
  assert.equal(await f.send({ text: privateBody, eventId: 'private-review-id' }), true);
  assert.deepEqual(stages, ['account-scope-rejected', 'shown-toast']);
  assert.equal(JSON.stringify(stages).includes(privateBody), false);
  assert.equal(JSON.stringify(stages).includes('private-review-id'), false);
});

test('business notices use the enabled available pet and do not also show a workspace toast', async () => {
  const f = fixture();
  assert.equal(await f.send(), true);
  assert.deepEqual(f.calls.map(({ name, channel }) => [name, channel]), [['overlay', 'pet']]);
});

for (const unavailable of ['disabled', 'unavailable', 'missing', 'destroyed']) {
  test('business notices use the existing workspace toast when the pet is ' + unavailable, async () => {
    const f = fixture();
    if (unavailable === 'disabled') f.state.petEnabled = false;
    if (unavailable === 'unavailable') f.state.petAvailable = false;
    if (unavailable === 'missing') f.state.overlay = null;
    if (unavailable === 'destroyed') f.pet.destroyed = true;
    assert.equal(await f.send({}, f.settings), true);
    assert.deepEqual(f.calls.map(({ name, channel }) => [name, channel]), [['workspace', 'toast']]);
  });
}

test('feedback stays in its source work window even when the pet is enabled', async () => {
  const f = fixture();
  assert.equal(await f.send({ kind: 'feedback' }, f.settings), true);
  assert.deepEqual(f.calls.map(({ name, channel }) => [name, channel]), [['settings', 'toast']]);
});

test('scoped overlay feedback prefers the workspace and falls back to its own toast with no work windows', async () => {
  const f = fixture();
  assert.equal(await f.send({ kind: 'feedback' }, f.pet), true);
  assert.deepEqual(f.calls.map(({ name, channel }) => [name, channel]), [['workspace', 'toast']]);
  f.calls.length = 0; f.state.works = [];
  assert.equal(await f.send({ kind: 'feedback' }, f.pet), true);
  assert.deepEqual(f.calls.map(({ name, channel }) => [name, channel]), [['overlay', 'toast']]);
});

test('unscoped feedback is confined to its source, including login failures on the overlay', async () => {
  const f = fixture();
  assert.equal(await f.send({ kind: 'feedback', scope: '' }, f.pet), true);
  assert.equal(await f.send({ kind: 'feedback', scope: '' }, f.settings), true);
  assert.deepEqual(f.calls.map(({ name, channel }) => [name, channel]), [['overlay', 'toast'], ['settings', 'toast']]);
  f.pet.reply = false; f.calls.length = 0;
  assert.equal(await f.send({ kind: 'feedback', scope: '' }, f.pet), false);
  assert.deepEqual(f.calls.map(({ name, channel }) => [name, channel]), [['overlay', 'toast']]);
});

test('only registered trusted top-level desktop frames may request a notice', async () => {
  const f = fixture(), stranger = f.window('stranger', 'desk.html');
  assert.equal(await f.present(f.event(stranger), f.packet()), false);
  assert.equal(await f.present({ ...f.event(f.workspace), senderFrame: {} }, f.packet()), false);
  f.workspace.url = 'https://example.invalid/desk.html';
  assert.equal(await f.send(), false);
  f.workspace.url = pathToFileURL(path.resolve(__dirname, '../desk.html')).href;
  f.workspace.destroyed = true;
  assert.equal(await f.send(), false);
  assert.equal(f.calls.length, 0);
});

test('empty or stale business scopes and stale scoped feedback cannot be presented', async () => {
  const f = fixture();
  for (const changes of [{ scope: '' }, { scope: 'account-b' }, { scope: {} }, { kind: 'feedback', scope: 'account-b' }]) {
    assert.equal(await f.send(changes), false);
  }
  assert.equal(f.calls.length, 0);
});

test('a target that navigated outside the trusted desktop is skipped without exposing packet text', async () => {
  const f = fixture(); f.pet.url = 'https://example.invalid/';
  assert.equal(await f.send(), true);
  assert.deepEqual(f.calls.map(({ name, channel }) => [name, channel]), [['workspace', 'toast']]);
});

test('an explicit pet refusal falls back once to the workspace toast', async () => {
  const f = fixture(); f.pet.reply = false;
  assert.equal(await f.send(), true);
  assert.deepEqual(f.calls.map(({ name, channel }) => [name, channel]), [['overlay', 'pet'], ['workspace', 'toast']]);
});

test('destroyed work targets and known refusals are skipped until a valid existing toast accepts', async () => {
  const f = fixture(); f.state.petEnabled = false; f.workspace.destroyed = true; f.settings.reply = false;
  assert.equal(await f.send({}, f.pet), true);
  assert.deepEqual(f.calls.map(({ name, channel }) => [name, channel]), [['settings', 'toast'], ['overlay', 'toast']]);
});

for (const state of ['hidden', 'minimized']) {
  test('a ' + state + ' workspace cannot consume a toast and an available overlay may render it', async () => {
    const f = fixture(); f.state.petEnabled = false; f.state.works = [f.workspace];
    if (state === 'hidden') f.workspace.visible = false;
    if (state === 'minimized') f.workspace.minimized = true;
    assert.equal(await f.send({}, f.pet), true);
    assert.deepEqual(f.calls.map(({ name, channel }) => [name, channel]), [['overlay', 'toast']]);
  });
}

test('an empty native overlay may render a toast, but controller suppression prevents it', async () => {
  const f = fixture(); f.state.petEnabled = false; f.state.works = []; f.pet.visible = false;
  assert.equal(await f.send({}, f.pet), true);
  assert.deepEqual(f.calls.map(({ name, channel }) => [name, channel]), [['overlay', 'toast']]);
  f.calls.length = 0; f.state.overlayToastAvailable = false;
  assert.equal(await f.send({}, f.pet), false);
  assert.equal(f.calls.length, 0);
});

test('a rejected execution has an uncertain outcome and never triggers another surface or an event retry', async () => {
  const f = fixture(); f.pet.reply = () => Promise.reject(Error('renderer acknowledgement lost'));
  assert.equal(await f.send({ eventId: 'message-1' }), false);
  assert.equal(await f.send({ eventId: 'message-1' }, f.settings), false);
  assert.deepEqual(f.calls.map(({ name, channel }) => [name, channel]), [['overlay', 'pet']]);
});

test('only an explicit false permits fallback; a missing execution acknowledgement stays uncertain', async () => {
  const f = fixture(); f.pet.reply = undefined;
  assert.equal(await f.send(), false);
  assert.equal(f.calls.length, 1);
});

test('account changes during an acknowledgement cannot trigger a fallback into the new account', async () => {
  const f = fixture(), waiting = deferred(); f.pet.reply = waiting.promise;
  const result = f.send({ eventId: 'message-1' }); await turns();
  f.state.scope = 'account-b'; waiting.resolve(false);
  assert.equal(await result, false);
  assert.equal(f.calls.length, 1);
});

for (const change of ['navigation', 'destruction', 'replacement']) {
  test('source ' + change + ' during an acknowledgement prevents fallback', async () => {
    const f = fixture(), waiting = deferred(); f.pet.reply = waiting.promise;
    const result = f.send(); await turns();
    if (change === 'navigation') f.workspace.url = 'https://example.invalid/';
    if (change === 'destruction') f.workspace.destroyed = true;
    if (change === 'replacement') f.state.works = [f.window('replacement', 'desk.html'), f.settings];
    waiting.resolve(false);
    assert.equal(await result, false);
    assert.equal(f.calls.length, 1);
  });
}

test('business IDs coalesce concurrent windows and suppress replays while distinct IDs still notify', async () => {
  const f = fixture(), waiting = deferred(); f.pet.reply = waiting.promise;
  const first = f.send({ eventId: 'message-1' }), second = f.send({ eventId: 'message-1' }, f.settings);
  await turns(); assert.equal(f.calls.length, 1);
  waiting.resolve(true);
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(await f.send({ eventId: 'message-1' }), true);
  assert.equal(f.calls.length, 1);
  f.pet.reply = true;
  assert.equal(await f.send({ eventId: 'message-2' }), true);
  f.state.scope = 'account-b';
  assert.equal(await f.send({ eventId: 'message-1' }), true);
  assert.equal(f.calls.length, 3, 'the deduplication key includes the account scope');
});

test('feedback is never deduplicated by a business event ID', async () => {
  const f = fixture();
  for (let count = 0; count < 2; count++) assert.equal(await f.send({ kind: 'feedback', eventId: 'repeat' }), true);
  assert.equal(f.calls.length, 2);
});

test('known refusals may be retried once a renderer becomes available', async () => {
  const f = fixture(); f.state.works = []; f.pet.reply = false;
  assert.equal(await f.send({ eventId: 'message-1' }, f.pet), false);
  f.pet.reply = true;
  assert.equal(await f.send({ eventId: 'message-1' }, f.pet), true);
  assert.equal(f.calls.length, 3, 'pet plus local toast refused before one successful retry');
});

test('recent event memory evicts settled entries while preserving newer duplicates', async () => {
  const f = fixture();
  for (let index = 0; index < 513; index++) await f.send({ eventId: 'message-' + index });
  assert.equal(f.calls.length, 513);
  assert.equal(await f.send({ eventId: 'message-512' }), true);
  assert.equal(f.calls.length, 513);
  assert.equal(await f.send({ eventId: 'message-0' }), true);
  assert.equal(f.calls.length, 514, 'old settled entries cannot grow without bound');
});

test('a saturated in-flight cache does not evict reservations and create duplicate presentations', async () => {
  const f = fixture(), waiting = deferred(); f.pet.reply = waiting.promise;
  const pending = Array.from({ length: 512 }, (_, index) => f.send({ eventId: 'message-' + index }));
  await turns(); assert.equal(f.calls.length, 512);
  assert.equal(await f.send({ eventId: 'overflow' }), false);
  const duplicate = f.send({ eventId: 'message-0' }, f.settings);
  await turns(); assert.equal(f.calls.length, 512);
  waiting.resolve(true); await Promise.all([...pending, duplicate]);
});

test('packets have bounded text and duration and are serialized without executing their contents', async () => {
  const f = fixture();
  await f.send({ text: 'x'.repeat(3000), duration: 20000 });
  assert.equal(f.calls[0].packet.text.length, 2000);
  assert.equal(f.calls[0].packet.duration, 10000);
  await f.send({ kind: 'feedback', duration: -5 });
  assert.equal(f.calls[1].packet.duration, 1800);
  const hostile = '\" ); globalThis.unexpected = true; //\n${someExpression}`';
  const received = [];
  f.pet.reply = script => vm.runInNewContext(script, { window: { SoduWorkNotifications: {
    receive(packet, channel) { received.push({ packet, channel }); return true; },
  } } });
  assert.equal(await f.send({ text: hostile }), true);
  assert.equal(received[0].packet.text, hostile);
  assert.equal(received[0].channel, 'pet');
  for (const changes of [{ text: '' }, { text: {} }, { kind: 'native' }, { eventId: 'x'.repeat(1025) }]) {
    assert.equal(await f.send(changes), false);
  }
});
