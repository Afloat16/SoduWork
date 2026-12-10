'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm'), fs = require('node:fs'), path = require('node:path');
const tick = () => new Promise(resolve => setImmediate(resolve));
class Element {
  constructor() {this.children = []; this.value = '';}
  append(...nodes) {for (const node of nodes) {node.parent = this; this.children.push(node);}}
  before(node) {node.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this), 0, node);}
  after(node) {node.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this)+1, 0, node);}
  setAttribute() {}
  replaceChildren() {this.children = [];}
  remove() {this.parent.children = this.parent.children.filter(node => node !== this);}
  dispatchEvent(event) {this.event = event;}
}
function fixture(call) {
  const el = new Element(), composer = new Element(), input = new Element(); el.append(composer);
  el.querySelector = selector => selector === '#nchatFile' ? input : composer;
  const state = {draftId: 'draft-one'}, errors = [];
  const window = {SoduWorkMobileBridge: {call}};
  class Transfer {constructor() {this.files = []; this.items = {add: file => this.files.push(file)};}}
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../shared-conversation/library-picker.js'), 'utf8'),
    {window, document: {createElement: () => new Element()}, File, DataTransfer: Transfer, Event, Uint8Array, atob});
  const controller = window.SoduWorkMobileLibrary.mount(el, {state: () => state, say: text => errors.push(text)});
  return {el, input, state, errors, controller, button: el.children[0], panel: el.children[1]};
}
test('library selection passes actual file bytes through the existing composer input', async () => {
  const f = fixture(async method => method === 'libraryList'
    ? {items: [{id: 'proof', title: 'Proof'}]} : {name: 'proof.txt', data: 'QUJD', contentType: 'text/plain'});
  await f.button.onclick();
  assert.equal(f.input.files[0].name, 'proof.txt');
  assert.equal(f.input.files[0].type, 'text/plain');
  assert.equal(await f.input.files[0].text(), 'ABC');
  assert.equal(f.input.event.type, 'change');
  f.controller.destroy(); assert.equal(f.el.children.length, 1);
});
test('library completion after switching conversation never injects old materials', async () => {
  let complete;
  const f = fixture(async method => method === 'libraryList'
    ? {items: [{id: 'proof', title: 'Proof'}]} : new Promise(resolve => {complete = resolve;}));
  const picking = f.button.onclick(); await tick();
  f.state.draftId = 'different-draft';
  complete({name: 'proof.txt', data: 'QUJD', contentType: 'text/plain'}); await picking;
  assert.equal(f.input.files, undefined); assert.equal(f.input.event, undefined);
});
test('picker errors can be retried without attaching an empty file or changing the draft', async () => {
  let failed = true;
  const f = fixture(async () => {if (failed) throw Error('offline'); return {name: 'empty', data: ''};});
  await f.button.onclick();
  assert.equal(f.errors[0], 'offline');
  failed = false; await f.button.onclick();
  assert.match(f.errors[1], /非空/);
  assert.equal(f.input.files, undefined);
  assert.equal(f.button.disabled, false);
});
test('cancel leaves existing materials unchanged', async () => {
  const f = fixture(async () => ({cancelled: true}));
  f.input.files = ['existing']; await f.button.onclick();
  assert.deepEqual(f.input.files, ['existing']); assert.equal(f.input.event, undefined);
});
