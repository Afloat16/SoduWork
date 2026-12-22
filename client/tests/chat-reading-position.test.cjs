'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { limitSnapshot } = require('../main/pi-session/snapshot-window');

function setup() {
  let total = 220, start = 60;
  const scroll = { scrollTop: 250, scrollHeight: 4000, clientHeight: 600,
    __soduworkScrollFollow: { follow: false, interaction: 0 },
    getBoundingClientRect: () => ({ top: 100, bottom: 700 }),
    querySelectorAll: () => Array.from({ length: 160 }, (_, index) => ({
      dataset: { chatNode: 'message:' + index },
      getBoundingClientRect: () => ({ top: 100 + index * 20 - scroll.scrollTop, bottom: 120 + index * 20 - scroll.scrollTop }),
    })),
  };
  const ctx = { _ref: 'chat-ref', _viewEpoch: 1, _draftScopeEpoch: 0, _messageWindowSize: 160,
    _snap: { history: { messageStart: start, totalMessages: total } },
    _mount: () => ({ querySelector: () => scroll }),
    _render: () => { start = ctx._snap.history.messageStart; },
  };
  const requests = [];
  let waitForSnapshot = null;
  let project = value => value;
  ctx._api = () => ({ snapshot: async (ref, options) => {
    requests.push({ ref, ...options });
    if (waitForSnapshot) await waitForSnapshot;
    return { ok: true, snapshot: project(limitSnapshot({ messages: Array.from({ length: total }, (_, index) => ({ text: 'message-' + index })) }, options)) };
  } });
  const global = { window: null, requestAnimationFrame: fn => fn() }; global.window = global;
  const file = path.join(__dirname, '../components/panels/chat-reading-position.js');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), global);
  const reading = global.ChatReadingPosition.create(ctx);
  return { ctx, scroll, requests, reading, global,
    reopen: extra => { total += extra || 0; ctx._messageWindowSize = 80;
      ctx._snap = limitSnapshot({ messages: Array.from({ length: total }, (_, index) => ({ text: 'message-' + index })) });
      start = ctx._snap.history.messageStart; scroll.scrollTop = 0; },
    pause: value => { waitForSnapshot = value; },
    project: value => { project = value; },
    visibleMessage: () => start + Math.floor(scroll.scrollTop / 20),
  };
}

test('reopening expanded history requests the saved window before restoring the visible message', async () => {
  const view = setup(), saved = view.reading.capture();
  const visible = view.visibleMessage();
  view.reopen(20);
  await view.reading.restore(saved, () => true);
  assert.equal(view.requests[0].messageLimit, 180);
  assert.equal(view.visibleMessage(), visible);
  assert.equal(view.scroll.scrollTop, 250);
  assert.equal(view.scroll.__soduworkScrollFollow.follow, false);
});

test('same-chat refresh during history loading restores the anchor and retains the newest live tail', async () => {
  const view = setup(), saved = view.reading.capture(); view.reopen();
  let finish; view.pause(new Promise(resolve => { finish = resolve; }));
  const pending = view.reading.restore(saved);
  view.ctx._snap = { ...view.ctx._snap, status: 'streaming', messages: view.ctx._snap.messages.slice() };
  view.ctx._snap.messages[79] = { text: 'newest live text' };
  view.project(snapshot => ({ ...snapshot, status: 'streaming',
    messages: snapshot.messages.slice(0, -1).concat({ text: 'newest live text' }) }));
  finish();
  assert.equal(await pending, true);
  assert.equal(view.visibleMessage(), saved.anchor.index);
  assert.equal(view.ctx._snap.messages.at(-1).text, 'newest live text');
  assert.equal(view.ctx._snap.status, 'streaming');
  assert.equal(view.ctx._snap.history.messageStart, 60);
  assert.equal(view.ctx._snap.messages.length, 160);
  assert.equal(view.requests.length, 2);
});

test('reading anchors use runtime projection indices across hidden internal messages', async () => {
  const view = setup(), acc = require('../main/pi-session/event-stream').create();
  for (let i = 0; i < 220; i++) acc.push({ type: 'message_end', message: {
    role: 'user', content: [{ type: 'text', text: 'message-' + i }],
  } });
  acc.state.auditHidden = Array.from({ length: 20 }, (_, i) => i + 80);
  const projection = acc.uiSnapshot({ messageLimit: 160 });
  view.ctx._snap = projection; view.scroll.scrollTop = 550;
  const saved = view.reading.capture();
  assert.equal(saved.messageLimit, 160);
  assert.equal(saved.anchor.index, 107);
  view.reopen(); view.project(() => projection);
  assert.equal(await view.reading.restore(saved), true);
  assert.equal(view.scroll.scrollTop, 550);
});

test('restoration corrects virtualized layout after the anchor enters the viewport', async () => {
  const view = setup(), saved = view.reading.capture(); view.reopen();
  const frames = []; view.global.requestAnimationFrame = fn => frames.push(fn);
  const pending = view.reading.restore(saved); await new Promise(resolve => setImmediate(resolve));
  assert.ok(frames.length);
  frames.shift()();
  if (frames.length) frames.shift()();
  // Content-visibility replaces estimated off-screen heights after scrolling.
  const nodes = view.scroll.querySelectorAll;
  view.scroll.querySelectorAll = () => nodes().map(node => ({ ...node, getBoundingClientRect: () => {
    const bounds = node.getBoundingClientRect(); return { top: bounds.top + 80, bottom: bounds.bottom + 80 };
  } }));
  for (let i = 0; frames.length && i < 30; i++) frames.shift()();
  assert.equal(await pending, true);
  assert.equal(view.scroll.scrollTop, 330);
});

test('reading restoration uses the current scroll helper pause policy', async () => {
  const view = setup(), saved = view.reading.capture(); view.reopen();
  let paused = false;
  view.scroll.__soduworkScrollFollow.pause = () => { paused = true; view.scroll.__soduworkScrollFollow.follow = false; };
  assert.equal(await view.reading.restore(saved), true);
  assert.equal(paused, true);
});

test('a late history response cannot restore into a different conversation', async () => {
  const view = setup(), saved = view.reading.capture();
  view.reopen();
  let finish; view.pause(new Promise(resolve => { finish = resolve; }));
  const pending = view.reading.restore(saved, () => true);
  view.ctx._ref = 'new-ref'; view.ctx._viewEpoch++;
  finish();
  assert.equal(await pending, false);
  assert.equal(view.scroll.scrollTop, 0);
  assert.equal(view.ctx._snap.history.messageStart, 140);
});

test('user scrolling while history is loading takes precedence over the old reading snapshot', async () => {
  const view = setup(), saved = view.reading.capture();
  view.reopen();
  let finish; view.pause(new Promise(resolve => { finish = resolve; }));
  const pending = view.reading.restore(saved, () => true);
  view.scroll.__soduworkScrollFollow.interaction++;
  view.scroll.scrollTop = 400;
  finish();
  assert.equal(await pending, false);
  assert.equal(view.scroll.scrollTop, 400);
});

test('search expands the current transcript and locates its actual message indices', async () => {
  const view = setup(); view.reopen();
  assert.equal(await view.reading.revealSearchMatch('message-12'), true);
  assert.equal(view.scroll.scrollTop, 216);
  assert.equal(view.requests[0].messageLimit, 2000);
});

test('a device search jumps to the exact clipped message even when title terms are outside the page', async () => {
  const { ctx, reading, scroll, requests } = setup();
  ctx._snap = { devicePage: true, localReplica: true, history: { messageStart: 180, messageEnd: 220,
    totalMessages: 220, messageLimit: 40, pageRevision: 'rev' } };
  const hit = { messageIndex: 192, pageRevision: 'rev' };
  assert.equal(await reading.revealSearchMatch('Research needle', undefined, hit), true);
  assert.equal(scroll.scrollTop, 216);
  scroll.scrollTop = 40;
  for (const invalid of [{ ...hit, pageRevision: 'old' }, { ...hit, messageIndex: 220 }]) {
    assert.equal(await reading.revealSearchMatch('Research needle', undefined, invalid), false);
    assert.equal(scroll.scrollTop, 40);
  }
  assert.deepEqual(requests, [], 'An indexed match in this page needs no larger snapshot');
});

test('expanding a device page preserves the selected Agent and model metadata', async () => {
  const view = setup();
  const base = view.ctx._snap;
  view.ctx._snap = { ...base, devicePage: true, localReplica: true, adapterId: 'pi',
    displayName: 'Pi', previewAccessMode: 'readonly', modelSelection: { name: 'chosen', providerId: 'provider-a' },
    historyRecovery: { mode: 'device-history', incomplete: true } };
  view.ctx._messageWindowSize = 80;
  assert.equal(await view.reading.restore({ follow: false, messageStart: 0, messageLimit: 160 }), true);
  assert.equal(view.ctx._snap.devicePage, true);
  assert.equal(view.ctx._snap.adapterId, 'pi');
  assert.equal(view.ctx._snap.modelSelection.name, 'chosen');
  assert.equal(view.ctx._snap.modelSelection.providerId, 'provider-a');
  assert.equal(view.ctx._snap.previewAccessMode, 'readonly');
  assert.deepEqual(view.ctx._snap.historyRecovery, { mode: 'device-history', incomplete: true });
});

test('search positioning cannot scroll a replacement conversation or override user scrolling', async () => {
  for (const change of ['conversation', 'interaction']) {
    const view = setup(); view.reopen();
    let finish; view.pause(new Promise(resolve => { finish = resolve; }));
    const pending = view.reading.revealSearchMatch('message-12');
    if (change === 'conversation') { view.ctx._ref = 'other'; view.ctx._viewEpoch++; }
    else view.scroll.__soduworkScrollFollow.interaction++;
    view.scroll.scrollTop = 400; finish();
    assert.equal(await pending, false, change); assert.equal(view.scroll.scrollTop, 400, change);
  }
});

function pageSnapshot(start, revision) {
  return { localReplica: true, history: { messageStart: start, messageEnd: start + 1,
    messageIndices: [start], pageRevision: revision, pageBytes: 100 }, messages: [{ text: 'm' + start }] };
}

test('returning with an unchanged preview revision reuses bounded message data only', () => {
  const cache = setup().global.ChatReadingPosition.createPageCache();
  const source = { ...pageSnapshot(4, 'v1'), accessControl: { private: true } };
  const reading = { follow: false, anchor: { index: 4, offset: 8 } };
  cache.enter('one:chat', 'v1');
  cache.save('one:chat', 'v1', source);
  cache.leave('one:chat', reading);
  cache.enter('two:chat', 'v1');
  assert.equal(cache.find('two:chat', 'v1', () => true), null);
  assert.equal(cache.find('one:chat', 'v1', () => true), null);
  assert.deepEqual(cache.enter('one:chat', 'v1'), reading);
  const page = cache.find('one:chat', 'v1', history => history.messageEnd === 5);
  assert.equal(page.messages[0].text, 'm4');
  assert.equal(page.accessControl, undefined);
  cache.leave('one:chat', reading);
  assert.deepEqual(cache.enter('one:chat', ''), reading);
  cache.save('one:chat', '', source);
  assert.equal(cache.find('one:chat', '', () => true), null);
  assert.equal(cache.find('one:chat', 'v1', () => true), null);
  cache.save('one:chat', 'v2', source);
  assert.equal(cache.find('one:chat', 'v2', () => true), null);
  cache.leave('one:chat', { follow: true });
  assert.equal(cache.enter('one:chat', 'v2'), undefined);
});

test('page retention observes its byte budget, four background chats and expiry without closing a chat', async () => {
  const { global } = setup();
  const scheduled = new Map();
  let now = 1;
  global.Date = { now: () => now };
  global.setTimeout = (fn, ms) => { scheduled.set(fn, now + ms); return fn; };
  global.clearTimeout = fn => scheduled.delete(fn);
  const cache = global.ChatReadingPosition.createPageCache({ ttl: 200, budget: 4800 });
  const has = (key, start) => cache.find(key, 'version', h => h.messageStart === start) !== null;
  const remember = (key, start) => cache.save(key, 'version', pageSnapshot(start, 'version'));
  for (const key of ['a', 'b', 'c', 'd', 'e']) {
    cache.enter(key, 'version'); remember(key, 0); cache.leave(key, { follow: false, anchor: { index: 0 } });
  }
  assert.ok(cache.enter('a', 'version'));
  assert.equal(has('a', 0), false, 'Least-recent background conversation evicted before TTL');
  cache.enter('e', 'version');
  for (let start = 1; start < 8; start++) remember('e', start);
  assert.equal(has('e', 0), false, 'Oldest pages evicted when a single chat uses the budget');
  assert.equal(has('e', 7), true);
  cache.leave('e', { follow: false, anchor: { index: 7 } });
  now += 201;
  for (const [fn, deadline] of [...scheduled]) if (deadline <= now) fn();
  assert.equal(scheduled.size, 0, 'Last idle entry releases its expiration timer');
  assert.ok(cache.enter('e', 'version'), 'Lightweight bookmark outlives page expiry');
  assert.equal(has('e', 7), false);
  remember('e', 8); cache.clear();
  assert.equal(cache.enter('e', 'version'), undefined);
  assert.equal(has('e', 8), false);
});

test('following the live tail records no anchor and measures no archived or live rows', () => {
  const { reading, scroll } = setup();
  scroll.__soduworkScrollFollow.follow = true;
  scroll.getBoundingClientRect = () => { throw Error('unexpected geometry read'); };
  assert.equal(reading.capture().follow, true);
  reading.bind('a', 'one'); reading.leave('a', 'one');
});

test('a mid-open interaction suppresses restoration but a later departure saves the new bookmark', async () => {
  const { reading, ctx } = setup();
  reading.bind('chat', 'owner');
  reading.leave('chat', 'owner');
  ctx._ref = 'new handle';
  assert.equal(await reading.resume('chat', 'owner', () => false), false);
  reading.leave('chat', 'owner');
  assert.ok(await reading.resume('chat', 'owner', () => true));
  reading.clear('chat', 'owner');
  assert.equal(await reading.resume('chat', 'owner'), false);
});
