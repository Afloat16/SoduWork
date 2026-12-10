'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../shared-conversation/handoff-adapter.js'), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  class Node {
    constructor() {this.children = []; this.dataset = {}; this.label = {}; this.events = {};}
    querySelector(selector) {return selector === 'b' ? this.label : null;}
    append(child) {child.parent = this; this.children.push(child);}
    remove() {this.parent.children = this.parent.children.filter(child => child !== this);}
    setAttribute() {}
    addEventListener(name, fn, options) {this.events[name] = event => {if (!options.signal.aborted) fn(event);};}
    click() {if (!this.disabled) this.events.click({preventDefault() {}, stopPropagation() {}});}
  }
  const pop = new Node(), input = {value: '按这些内容继续安排'}, messages = [];
  const state = {ref: 'session-a'}, calls = [], selections = [];
  let select = async () => {};
  const window = {
    SoduWorkMobileComposerActions: {select: async id => {selections.push(id); return select(id);}},
    soduWorkAPI: {conversationSession: {snapshot: () => {throw Error('selection must not read history');}}},
    SoduWorkMobileSession: {taskId: ref => ref ? 'task-' + ref : ''},
    SoduWorkMobileBridge: {call: async (method, args) => {calls.push({method, args}); throw Error('selection must not submit');}},
  };
  const sandbox = {window, document: {createElement: () => new Node()}, AbortController};
  vm.runInNewContext(source, sandbox);
  const control = window.SoduWorkMobileHandoff.mount({querySelector: s => s === '#nchatMorePop' ? pop : input},
    {state: () => state, say: text => messages.push(text)});
  return {pop, input, state, calls, selections, messages, control, select: value => {select = value;}};
}
// The plus entry now has the same selection contract as the slash entry in
// both new and existing chats; the explicit conversion sheet is not invoked.
test('all plus entries select capabilities in existing and new conversations without submitting', async () => {
  for (const ref of ['session-a', '']) {
    const f = fixture(); f.state.ref = ref; f.control.render();
    assert.deepEqual(f.pop.children.map(row => row.label.textContent), ['新建需求', '创建自动化', '制作插件']);
    for (const button of f.pop.children) {button.click(); await flush();}
    assert.deepEqual(f.selections, ['work.requirement.create', 'work.automation.create', 'work.plugin.create']);
    assert.equal(f.calls.length, 0);
    assert.equal(f.input.value, '按这些内容继续安排');
    assert.equal(f.pop.hidden, true);
    assert.deepEqual(f.messages, []);
  }
});

test('selection failure keeps draft and allows retry without claiming creation', async () => {
  const f = fixture(); f.select(async () => {throw Error('输入区域尚未准备好');});
  f.pop.children[0].click(); await flush();
  assert.deepEqual(f.messages, ['输入区域尚未准备好']);
  assert.equal(f.input.value, '按这些内容继续安排');
  assert.equal(f.pop.children[0].disabled, false);
  f.select(async () => {}); f.pop.children[0].click(); await flush();
  assert.equal(f.selections.length, 2); assert.equal(f.calls.length, 0);
});

test('busy selection prevents duplicate entry and unlocks without a creation toast', async () => {
  const f = fixture(); let resolve; f.select(() => new Promise(done => {resolve = done;}));
  f.pop.children[1].click(); f.pop.children[1].click();
  assert.equal(f.selections.length, 1);
  resolve(null); await flush();
  assert.deepEqual(f.messages, []); assert.equal(f.pop.children[1].disabled, false);
});

test('late selection error after switching away and back is discarded', async () => {
  const f = fixture(); let reject; f.select(() => new Promise((_, fail) => {reject = fail;}));
  f.pop.children[0].click(); f.state.ref = 'session-b'; f.control.render();
  f.state.ref = 'session-a'; f.control.render();
  reject(Error('stale')); await flush();
  assert.equal(f.calls.length, 0); assert.deepEqual(f.messages, []);
});

test('destroy removes entries and suppresses late errors', async () => {
  const f = fixture(); let reject; f.select(() => new Promise((_, fail) => {reject = fail;}));
  f.pop.children[0].click(); f.control.destroy(); reject(Error('stale')); await flush();
  assert.equal(f.pop.children.length, 0); assert.deepEqual(f.messages, []);
});
