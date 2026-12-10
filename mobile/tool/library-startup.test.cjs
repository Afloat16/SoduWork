'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const {createHarness} = require('./native-composer-harness.cjs');
const source = fs.readFileSync(path.join(__dirname, '../shared-conversation/entry.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const files = [
  {name: 'first.txt', data: 'QUJD', contentType: 'text/plain'},
  {name: 'second.txt', data: 'REVG', contentType: 'text/plain'},
];

function host({failIndex = 1, loseReceipt = false} = {}) {
  let pending = true, draft = 'Original complete library request';
  const calls = [];
  return {calls, setDraft(value) {draft = value;}, async call(method, args) {
    calls.push({method, args});
    if (method === 'ready') return {scope: 'fixture-owner', initialDraft: draft, nativeComposer: true,
      clearNewDraft: pending, ...(pending ? {initialLibraryCount: files.length} : {})};
    if (method === 'initialLibraryFile') {
      if (args.index === failIndex) {failIndex = -1; throw Error('temporary file read');}
      return files[args.index];
    }
    if (method === 'initialLibraryReady') {
      assert.equal(args.count, files.length); pending = false;
      if (loseReceipt) {loseReceipt = false; throw Error('receipt reply lost');}
    }
    if (method === 'draft') draft = args.text;
    return {ok: true};
  }};
}

function page(host) {
  const attached = [], listeners = new Map(), inputListeners = new Map(), registrations = [];
  const input = {value: '', setAttribute() {}, focus() {},
    addEventListener(name, fn) {inputListeners.set(name, fn); registrations.push(name);},
    dispatchEvent(event) {inputListeners.get(event.type)?.(event);}};
  const picker = {files: [], dispatchEvent(event) {
    assert.equal(event.type, 'change'); attached.push(...this.files);
  }};
  const boot = {removed: false, children: [], textContent: '',
    remove() {this.removed = true;}, appendChild(child) {this.children.push(child);}};
  const notice = {}, pop = {hidden: true}, timers = new Set();
  const document = {documentElement: {dataset: {}},
    getElementById(id) {return {nchatInput: input, nchatFile: picker, conversationNotice: notice,
      conversationBoot: boot.removed ? null : boot}[id];},
    querySelector: () => pop, addEventListener() {}, createElement: () => ({})};
  const noop = () => {};
  const session = {open: noop, snapshot: noop, send: noop, conversationRuntimes: noop,
    selectAgent: noop, selectModel: noop, runtimes: async () => ({runtimes: [{id: 'pi'}]})};
  let composerStarts = 0;
  const window = {soduWorkAPI: {conversationSession: session},
    SoduWorkMobileBridge: {call: (method, args) => host.call(method, args), listen: () => noop},
    SoduWorkMobileSession: {initialize: noop, dispose: noop, peekDirectory: () => ({})},
    SoduWorkMobileDrafts: {initialize: noop, suggest: noop, flush: noop},
    SoduWorkMobileSelection: {defaultModel: () => null},
    NativeChat: {clearDraft: noop, prepare: noop, rememberComposerDraft: noop},
    SoduWorkNativeComposer: {start() {composerStarts++;}},
    addEventListener(name, fn) {if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn);},
    removeEventListener() {}};
  let reloads = 0;
  vm.runInNewContext(source, {window, document, File, Uint8Array, atob,
    location: {reload() {reloads++;}}, Event: class {constructor(type) {this.type = type;}},
    DataTransfer: class {constructor() {this.files = []; this.items = {add: file => this.files.push(file)};}},
    MutationObserver: class {observe() {} disconnect() {}},
    setTimeout(fn, delay) {const timer = {fn, delay}; timers.add(timer); return timer;},
    clearTimeout(timer) {timers.delete(timer);}});
  return {attached, input, boot, document, registrations, get reloads() {return reloads;},
    get composerStarts() {return composerStarts;},
    close() {for (const fn of listeners.get('pagehide') || []) fn();}};
}

test('partial startup import keeps the draft and retries the whole batch once', async () => {
  const h = host(), first = page(h); await tick();
  assert.equal(first.input.value, 'Original complete library request');
  assert.deepEqual(first.attached, []);
  assert.equal(first.boot.removed, false);
  assert.equal(first.document.documentElement.dataset.conversationReady, undefined);
  assert.equal(first.boot.children.length, 1);
  assert.equal(h.calls.some(row => row.method === 'initialLibraryReady'), false);
  first.boot.children[0].onclick(); assert.equal(first.reloads, 1); first.close();
  const retry = page(h); await tick();
  assert.equal(retry.boot.removed, true);
  assert.equal(retry.attached.length, 2);
  assert.deepEqual(await Promise.all(retry.attached.map(file => file.text())), ['ABC', 'DEF']);
  assert.equal(retry.input.value, 'Original complete library request');
  assert.equal(h.calls.filter(row => row.method === 'initialLibraryReady').length, 1);
  assert.deepEqual(h.calls.filter(row => row.method === 'initialLibraryFile').map(row => row.args.index), [0, 1, 0, 1]);
  retry.close();
});

test('an acknowledged import does not return after removal and remount', async () => {
  const h = host(), failed = page(h); await tick(); failed.close();
  const imported = page(h); await tick();
  assert.equal(imported.attached.length, 2);
  imported.attached.splice(0);
  h.setDraft('Edited after removing the files'); imported.close();
  const remount = page(h); await tick();
  assert.equal(remount.attached.length, 0);
  assert.equal(remount.input.value, 'Edited after removing the files');
  assert.equal(h.calls.filter(row => row.method === 'initialLibraryReady').length, 1);
  remount.close();
});

test('a lost accepted receipt retries in place without recreating the editor', async () => {
  const h = host({failIndex: -1, loseReceipt: true}), current = page(h); await tick();
  assert.equal(current.boot.removed, false);
  assert.equal(current.document.documentElement.dataset.conversationReady, undefined);
  assert.equal(current.attached.length, 2);
  assert.equal(current.input.value, 'Original complete library request');
  assert.equal(current.boot.children[0].textContent, '重试');
  assert.equal(current.composerStarts, 1);
  const registrations = [...current.registrations];
  current.input.value = 'Edited while confirming the import';
  current.input.dispatchEvent({type: 'input'});
  current.boot.children[0].onclick(); await tick();
  assert.equal(current.reloads, 0);
  assert.equal(current.composerStarts, 1);
  assert.equal(current.boot.removed, true);
  assert.equal(current.document.documentElement.dataset.conversationReady, 'true');
  assert.equal(current.input.value, 'Edited while confirming the import');
  assert.deepEqual(await Promise.all(current.attached.map(file => file.text())), ['ABC', 'DEF']);
  assert.deepEqual(current.registrations, registrations);
  assert.equal(h.calls.filter(row => row.method === 'ready').length, 1);
  assert.equal(h.calls.filter(row => row.method === 'initialLibraryReady').length, 2);
  assert.deepEqual(h.calls.filter(row => row.method === 'initialLibraryFile').map(row => row.args.index), [0, 1]);
  current.close();
});

for (const target of ['fixture-pc', 'fixture-cloud']) {
  test(`failed ${target} send retains selected library bytes and the edited draft`, async t => {
    let attempts = 0;
    const f = await createHarness(t, {respond(method) {
      if (method === 'send') {
        if (++attempts === 1) throw Error('temporary send failure');
        return {ok: true, taskId: 'library-retry'};
      }
    }});
    f.w.SoduWorkMobileSession.setDraftTarget({runnerId: target,
      runnerKind: target === 'fixture-pc' ? 'work-computer' : 'cloud'});
    await f.command({action: 'files', files: files.map(file => ({...file, type: file.contentType}))});
    await f.until(() => f.latest().chips.length === 2);
    await f.command({action: 'edit', edit: 1, text: 'Keep this library request', start: 25, end: 25});
    const send = () => f.command({action: 'click', id: f.latest().toolbar.find(row => row.slot === 'send').id});
    await send(); await f.until(() => attempts === 1);
    await f.until(() => f.latest().text === 'Keep this library request' && f.latest().chips.length === 2);
    const first = f.calls.find(row => row.method === 'send');
    assert.equal(first.args.targetRunnerId, target);
    assert.deepEqual(first.args.files.map(file => file.data), files.map(file => file.data));
    await send(); await f.until(() => attempts === 2);
    const sent = f.calls.filter(row => row.method === 'send');
    assert.equal(sent[0].args.messageId, sent[1].args.messageId);
    assert.deepEqual(sent[1].args.files, sent[0].args.files);
    assert.deepEqual(f.errors, []);
  });
}
