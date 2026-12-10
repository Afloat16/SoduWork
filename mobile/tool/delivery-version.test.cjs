'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {JSDOM} = require('jsdom');

function fixture(t) {
  const dom = new JSDOM('<main id="messages"></main>', {runScripts: 'outside-only', url: 'https://test.invalid/'});
  t.after(() => dom.window.close());
  const w = dom.window, root = w.document.getElementById('messages'), calls = [];
  const manifest = round => ({id: 'receipt-' + round, revision: 'v' + round, source: 'cloud', sessionId: 'chat',
    filename: round === 1 ? 'old.txt' : 'new.txt', size: 3, files: [{path: round === 1 ? 'old.txt' : 'new.txt', size: 3}]});
  let round = 1, beforeRead;
  w.SoduWorkAPI = {
    taskStorageKey: () => 'account',
    getTaskDelivery: async () => {
      await beforeRead?.();
      calls.push({operation: 'current', round});
      return {state: 'synced', round, executionRef: 'run', delivery: manifest(round)};
    },
    getDelivery: async id => {
      calls.push({operation: 'receipt', id});
      return {delivery: manifest(Number(id.split('-').at(-1)))};
    },
    readLibraryBinary: async id => {
      calls.push({operation: 'read', id});
      return {blob: new Blob([id === 'receipt-1' ? 'OLD' : 'NEW'], {type: 'text/plain'})};
    },
  };
  w.soduWorkAPI = {localLibrary: {context: async () => ({owner: 'account', workRoot: 'isolated'}),
    call: async (operation, payload) => {
      calls.push({operation, payload});
      return operation === 'outputStatus' ? {ok: true, item: null}
        : {ok: true, item: {id: 'local-saved', filename: payload.name}};
    }}};
  w.eval(fs.readFileSync(path.resolve(__dirname, '../../client/api-library-local.js'), 'utf8'));
  w.SoduWorkLocalLibraryAPI.install(w.SoduWorkAPI, {scope: () => 'account',
    assertScope: value => assert.equal(value, 'account'), blobToBase64: async blob => Buffer.from(await blob.arrayBuffer()).toString('base64')});
  w.eval(fs.readFileSync(path.resolve(__dirname, '../../client/components/panels/chat-deliveries.js'), 'utf8'));
  const file = round => ({taskId: 'task', sourceRef: 'run', round, artifactId: 'file-' + round,
    name: round === 1 ? 'old.txt' : 'new.txt', role: 'output', primary: true, size: 3, at: round});
  const message = index => `<article class="nmsg ai" data-chat-node="message:${index}"></article>`;
  const snapshot = rounds => ({status: 'idle', cloudHandoff: {taskId: 'task'}, messages: rounds.map(round => ({role: 'assistant', ...(round ? {round} : {})}))});
  return {w, root, calls, file, message, snapshot, setRound: value => {round = value;}, delay: fn => {beforeRead = fn;}};
}
const tick = () => new Promise(resolve => setImmediate(resolve));

for (const retained of [false, true]) test(`real renderer and save API reject a newer package on ${retained ? 'retained unnumbered' : 'cold numbered'} history`, async t => {
  const f = fixture(t), {w, root, calls} = f;
  if (retained) {
    root.innerHTML = f.message(0);
    w.ChatDeliveries.decorate(root, [f.file(1)], 'view', f.snapshot([0]));
    root.insertAdjacentHTML('beforeend', f.message(1));
    w.ChatDeliveries.decorate(root, [f.file(2)], 'view', f.snapshot([0, 0]));
  } else {
    root.innerHTML = f.message(0) + f.message(1);
    w.ChatDeliveries.decorate(root, [f.file(1), f.file(2)], 'view', f.snapshot([1, 2]));
  }
  f.setRound(2);
  const old = root.firstElementChild.querySelector('[data-delivery]');
  assert.equal(old.querySelector('[data-delivery-title]').textContent, 'old.txt');
  await w.ChatDeliveries.handle(old.querySelector('[data-delivery-retry]'), {});
  assert.match(old.textContent, /成果已变化/);
  assert.equal(calls.some(row => ['read', 'upload', 'outputStatus'].includes(row.operation)), false);
});

test('late first hydration cannot attach the latest receipt to an unnumbered old card', async t => {
  const f = fixture(t), {w, root, calls} = f;
  root.innerHTML = f.message(0);
  const snapshot = f.snapshot([0]);
  w.ChatDeliveries.decorate(root, [f.file(1)], 'view', snapshot);
  let resume; f.delay(() => new Promise(resolve => {resume = resolve;}));
  w.ChatDeliveries.hydrate(root, {ref: 'view', snapshot});
  f.setRound(2); f.delay(null); resume(); await tick();
  const old = root.querySelector('[data-delivery]');
  assert.equal(w.ChatDeliveries.deliverySelection(old).deliveryId, undefined);
  await w.ChatDeliveries.handle(old.querySelector('[data-delivery-retry]'), {});
  assert.equal(calls.some(row => row.operation === 'upload'), false);
});

test('a verified old receipt saves original bytes after a newer task round completes', async t => {
  const f = fixture(t), {w, root, calls} = f;
  root.innerHTML = f.message(0);
  const snapshot = f.snapshot([0]);
  w.ChatDeliveries.decorate(root, [f.file(1)], 'view', snapshot);
  w.ChatDeliveries.hydrate(root, {ref: 'view', snapshot}); await tick();
  const old = root.querySelector('[data-delivery]');
  assert.equal(w.ChatDeliveries.deliverySelection(old).deliveryId, 'receipt-1');
  f.setRound(2);
  await w.ChatDeliveries.handle(old.querySelector('[data-delivery-retry]'), {});
  const saved = calls.find(row => row.operation === 'upload')?.payload;
  assert.equal(saved.name, 'old.txt');
  assert.equal(Buffer.from(saved.dataBase64, 'base64').toString(), 'OLD');
  assert.equal(saved.source.outputKey, JSON.stringify(['delivery', 'chat', 'v1']));
  assert.match(old.textContent, /已保存/);
});

test('delivery rejection chrome follows locale changes while filenames and message text remain intact', async t => {
  const f = fixture(t), {w, root} = f;
  const client = path.resolve(__dirname, '../../client');
  const manifest = JSON.parse(fs.readFileSync(path.join(client, 'core/locales/manifest.json'), 'utf8'));
  for (const file of manifest) w.eval(fs.readFileSync(path.join(client, 'core/locales', file), 'utf8'));
  for (const file of ['core/i18n-dom.js', 'core/i18n.js']) w.eval(fs.readFileSync(path.join(client, file), 'utf8'));
  w.eval(fs.readFileSync(path.resolve(__dirname, '../shared-conversation/locale-adapter.js'), 'utf8'));
  root.innerHTML = f.message(0);
  const userText = w.document.createElement('p');
  userText.dataset.userContent = '';
  userText.textContent = '成果已变化，请重新打开会话';
  root.prepend(userText);
  w.ChatDeliveries.decorate(root, [f.file(1)], 'view', f.snapshot([1]));
  f.setRound(2);
  const card = root.querySelector('[data-delivery]');
  await w.ChatDeliveries.handle(card.querySelector('[data-delivery-retry]'), {});
  const error = '成果已变化，请重新打开后保存';
  for (const locale of ['en-US', 'ja-JP', 'ko-KR', 'zh-CN']) {
    w.SoduWorkI18n.setLocale(locale, {persist: false, broadcast: false});
    w.SoduWorkI18n.translateNode(root);
    const status = card.querySelector('[data-delivery-status]').textContent;
    assert.ok(status.includes(w.SoduWorkI18n.translateText(error)), locale + ': ' + status);
    if (locale !== 'zh-CN') assert.ok(!status.includes(error));
    assert.equal(card.querySelector('[data-delivery-title]').textContent, 'old.txt');
    assert.equal(userText.textContent, '成果已变化，请重新打开会话');
  }
  const notice = w.document.createElement('div'); notice.id = 'conversationNotice'; root.append(notice);
  for (const source of [error, '成果正在收集，请稍后重试', '成果读取不完整，请重试', '成果已变化，请重新打开会话']) {
    notice.textContent = source;
    w.SoduWorkMobileLocale.apply('en-US');
    assert.equal(notice.textContent, w.SoduWorkI18n.translateText(source, 'en-US'));
    assert.notEqual(notice.textContent, source);
    w.SoduWorkMobileLocale.apply('zh-CN');
    assert.equal(notice.textContent, source);
  }
});
