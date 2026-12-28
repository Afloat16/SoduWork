'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const media = require('../components/panels/chat-media.js');
test('explicit media accepts signed HTTP URLs without relying on a filename extension', () => {
  const signed = 'https://storage.example/object?signature=a%2Bb&expires=123';
  assert.equal(media.spec({ type: 'video', items: [{ url: signed }] }).items[0].url, signed);
  assert.equal(media.spec({ type: 'image', items: [{ url: 'http://10.40.0.215/image' }] }).type, 'image');
});
test('invalid declarations cannot promote scripts, local paths or credential URLs into media', () => {
  for (const url of ['javascript:alert(1)', 'data:image/png;base64,AA==', 'file:///C:/secret', 'C:/secret.png', '//storage.example/a', 'https://user:password@example.com/a']) {
    assert.equal(media.spec({ type: 'image', items: [{ url }] }), null, url);
  }
  for (const declaration of [{}, { type: 'iframe', items: [{ url: 'https://example.com/a' }] },
    { type: 'image', items: [] }, { type: 'video', items: [{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }] }]) {
    assert.equal(media.spec(declaration), null);
  }
});
test('gallery preserves order and all images beyond nine; invalid members reject the whole declaration', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ url: 'https://example.com/' + i, title: String(i) }));
  assert.deepEqual(media.spec({ type: 'gallery', items }).items.map(item => item.title), items.map(item => item.title));
  assert.equal(media.spec({ type: 'gallery', items: [...items, { url: 'file:///private.png' }] }), null);
});
test('media identity includes the owning conversation', () => {
  assert.ok(media.same({ dataset: { chatMedia: 'conversation-a:media' } }, { dataset: { chatMedia: 'conversation-a:media' } }));
  assert.equal(media.same({ dataset: { chatMedia: 'conversation-a:media' } }, { dataset: { chatMedia: 'conversation-b:media' } }), false);
});
test('multi-item image declarations normalize consistently and reject the whole malformed set', () => {
  const local = ['清明上河图/00_完整长卷.jpg', '清明上河图/段3_原作分段高清.jpg',
    '清明上河图/03_原作细节.jpg', '清明上河图/05_清院本局部.jpg'];
  const payload = urls => JSON.stringify({ type: 'image', items: urls.map(url => ({ url })) });
  assert.deepEqual(media.localDeclaration(payload(local), true), { type: 'gallery', paths: local });
  const remote = local.map((_, i) => 'https://media.example/' + i);
  assert.equal(media.declaration(payload(remote)).type, 'gallery');
  assert.deepEqual(media.declaration(payload(remote)).items.map(item => item.url), remote);
  const shots = ['.soduwork/tmp/harp-desktop-6.png', '.soduwork/tmp/harp-mobile-500.png'];
  assert.deepEqual(media.localDeclaration(payload(shots), true).paths, shots);
  for (const mixed of [[...local, remote[0]], [remote[0], null], [local[0], '../x.png'],
    Array(101).fill(local[0]), [local[0], 'file:///outside.png']]) {
    assert.equal(media.localDeclaration(payload(mixed), true), null);
    assert.equal(media.declaration(payload(mixed)), null);
  }
  for (const bad of [{ url: remote[0], title: {} }, { url: remote[0], src: remote[1] }]) {
    assert.equal(media.spec({ type: 'image', items: [{ url: remote[0] }, bad] }), null);
  }
});
test('media declaration accepts the app sidebar quote-escaped JSON without relaxing URL checks', () => {
  const data = { type: 'video', items: [{ url: 'https://example.com/clip.mp4', muted: true }] };
  assert.equal(media.declaration(JSON.stringify(data)).type, 'video');
  assert.equal(media.declaration(JSON.stringify(data).replaceAll('"', '\\"')).items[0].url, data.items[0].url);
  assert.equal(media.declaration('{\\"type\\":\\"video\\",\\"items\\":[{\\"url\\":\\"javascript:alert(1)\\"}]}'), null);
  assert.equal(media.declaration('{\\"type\\":'), null);
});
const links = require('../components/panels/chat-output-links.js');
const flush = () => new Promise(resolve => setImmediate(resolve));
const image = { ok: true, mimeType: 'image/png', data: 'AA==' };
const busy = { ok: false, code: 'IMAGE_PREVIEW_TEMPORARY' };
const switched = { ok: false, code: 'ARTIFACT_SOURCE_CHANGED' };

function preview(t, read, extra = {}) {
  const owner = { isConnected: true, dataset: { outputScope: 'chat', outputImage: 'art' } };
  const listeners = new Map();
  const mediaNode = {
    tagName: 'IMG', src: '',
    addEventListener(type, listener) { listeners.set(type, listener); },
    removeAttribute(name) { if (name === 'src') this.src = ''; },
  };
  const figure = {
    isConnected: true, dataset: {}, closest: () => owner,
    querySelector(selector) {
      if (selector === 'img,video') return mediaNode;
      if (selector === '.nmedia-status') return status;
      if (selector === '.nmedia-retry') return retry;
      return null;
    },
  };
  const status = { textContent: '', setAttribute() {}, removeAttribute() {} }, retry = { hidden: true, onclick: null };
  t.after(() => links.resetDecorateCache());
  const api = { artifactAction: t.mock.fn(read) };
  links.hydrateImages({ querySelectorAll: () => [figure] }, [{ artifactId: 'art', name: 'art.png', ...extra }], { ref: 'chat', api });
  return { figure, owner, retry, mediaNode, calls: () => api.artifactAction.mock.callCount(), emit: type => listeners.get(type)() };
}

test('inline image recovery keeps the card loading and backs off twice before decoding', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const replies = [busy, busy, image];
  const card = preview(t, async () => replies.shift());
  await flush();
  for (const [delay, count] of [[500, 1], [1800, 2]]) {
    t.mock.timers.tick(delay - 1); await flush();
    assert.equal(card.calls(), count);
    assert.equal(card.figure.dataset.mediaState, 'loading');
    assert.equal(card.retry.hidden, true);
    t.mock.timers.tick(1); await flush();
  }
  assert.equal(card.calls(), 3);
  assert.equal(card.mediaNode.src, 'data:image/png;base64,AA==');
  card.emit('load');
  assert.equal(card.figure.dataset.mediaState, 'ready');
  t.mock.timers.tick(5000); await flush();
  assert.equal(card.calls(), 3);
});

test('permanent failures and decode errors stay available for manual retry without rereading', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const failure of [{ ok: false, code: 'ACCESS_DENIED' }, { ok: false }, { ...image, mimeType: 'text/html' }, image]) {
    const card = preview(t, async () => failure);
    await flush();
    if (failure === image) card.emit('error');
    t.mock.timers.tick(3000); await flush();
    assert.equal(card.calls(), 1);
    assert.equal(card.figure.dataset.mediaState, 'error');
    assert.equal(card.retry.hidden, false);
  }
});

test('runtime reauthorization only happens once and shares the inline read limit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const changed = preview(t, async () => switched);
  const replies = [busy, switched];
  const mixed = preview(t, async () => replies.shift() || busy);
  await flush();
  for (let i = 0; i < 4; i++) { t.mock.timers.tick(3000); await flush(); }
  assert.equal(changed.calls(), 2);
  assert.equal(mixed.calls(), 3);
  assert.equal(mixed.retry.hidden, false);
  mixed.retry.onclick({ preventDefault() {}, stopPropagation() {} }); await flush();
  assert.equal(mixed.calls(), 4);
});

test('queued image retries stop on account, version and conversation changes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previous = global.SoduWorkAPI;
  t.after(() => { global.SoduWorkAPI = previous; });
  let scope = 'first';
  global.SoduWorkAPI = { taskStorageKey: () => scope };
  for (const invalidate of [card => { card.owner.dataset.outputVersion = 'new'; },
    () => { scope = 'second'; }, () => links.resetDecorateCache(), card => { card.figure.isConnected = false; }]) {
    const card = preview(t, async () => busy);
    await flush();
    invalidate(card);
    t.mock.timers.tick(500); await flush();
    assert.equal(card.calls(), 1);
    assert.equal(card.mediaNode.src, '');
  }
});

test('waiting to retry does not hold any of the four visible image slots', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delayed = Array.from({ length: 4 }, () => preview(t, async () => busy));
  const next = preview(t, async () => image);
  await flush();
  assert.equal(next.mediaNode.src, 'data:image/png;base64,AA==');
  assert.deepEqual(delayed.map(card => card.calls()), [1, 1, 1, 1]);
});

test('a transient attachment listing failure refreshes the ticket, but a rejected image is not downloaded again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previous = { SoduWorkAPI: global.SoduWorkAPI, soduWorkAPI: global.soduWorkAPI };
  t.after(() => Object.assign(global, previous));
  let lists = 0;
  const downloads = [];
  global.SoduWorkAPI = {
    listAttachments: async () => {
      if (++lists === 1) throw Object.assign(Error('Unavailable'), { status: 503 });
      return [{ id: 'attachment', role: 'output', url: '/attachments/attachment?ticket=' + lists }];
    },
    attachmentUrl: row => row.url,
  };
  global.soduWorkAPI = { previewAttachment: async row => {
    downloads.push(row.url);
    return { ok: false, reason: 'Oversized image' };
  } };
  const card = preview(t, async () => image, { taskId: 'task', attachmentId: 'attachment' });
  await flush();
  t.mock.timers.tick(500); await flush();
  t.mock.timers.tick(3000); await flush();
  assert.deepEqual([lists, downloads, card.calls()], [2, ['/attachments/attachment?ticket=2'], 0]);
  assert.equal(card.retry.hidden, false);
  global.SoduWorkAPI.listAttachments = async () => {
    lists++;
    throw Object.assign(Error('Rejected'), { status: 503, retryable: false });
  };
  card.retry.onclick({ preventDefault() {}, stopPropagation() {} }); await flush();
  t.mock.timers.tick(3000); await flush();
  assert.equal(lists, 3);
});
