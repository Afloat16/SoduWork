'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../shared-conversation/acceptance-adapter.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  const calls = [], notices = [], scroll = {children: [], appendChild(node) {this.children.push(node);}};
  let poll, hide;
  let packet = {available: true, approvalId: 'a', artifactVersionId: 'v1', requirementVersion: 1,
    version: '["a","v1",1]', canDecide: true, readiness: {canApprove: true}, criteria: [], attachments: []};
  let decide = async () => ({ok: true});
  class Element {
    constructor() {this.dataset = {}; this.listeners = {}; this.nodes = {};}
    setAttribute() {}
    set innerHTML(value) {
      this.html = value;
      for (const key of ['textarea', '.mobile-review-error', '.mobile-review-files']) this.nodes[key] = {value: '', textContent: '', dataset: {}};
      this.nodes.input = {dataset: {}, addEventListener() {}};
      this.buttons = ['analyze', 'auto', 'reject', 'approve'].map(action => ({dataset: {action}}));
    }
    querySelector(key) {return this.nodes[key];}
    querySelectorAll() {return [...this.buttons, this.nodes.textarea, this.nodes.input];}
    addEventListener(type, fn) {this.listeners[type] = fn;}
    remove() {scroll.children = scroll.children.filter(row => row !== this);}
    replaceWith(node) {scroll.children[scroll.children.indexOf(this)] = node;}
    click(action) {return this.listeners.click({target: {closest: () => this.buttons.find(button => button.dataset.action === action)}});}
  }
  const context = {document: {getElementById: () => scroll, createElement: () => new Element()},
    setInterval(fn) {poll = fn; return 1;}, clearInterval() {},
    addEventListener(type, fn) {if (type === 'pagehide') hide = fn;}, petSay: value => notices.push(value),
    SoduWorkMobileBridge: {async call(method, args) {
      calls.push({method, ...args}); return args.action === 'load' ? {...packet} : decide(args);
    }}};
  context.window = context;
  vm.runInNewContext(source, context);
  return {context, calls, notices, scroll, panel: () => scroll.children[0],
    setPacket(value) {packet = {...packet, ...value};}, setDecision(fn) {decide = fn;},
    async start() {context.SoduWorkMobileAcceptance.start('task'); await tick();},
    async poll() {poll(); await tick();}, hide: () => hide()};
}
test('loading and polling a review never submit a decision and preserve its draft', async () => {
  const f = fixture(); await f.start();
  const panel = f.panel(); panel.querySelector('textarea').value = 'Keep this note';
  await f.poll();
  assert.equal(f.panel(), panel);
  assert.equal(panel.querySelector('textarea').value, 'Keep this note');
  assert.deepEqual(f.calls.map(row => row.action), ['load', 'load']);
  f.hide(); await f.poll(); assert.equal(f.calls.length, 2);
});
test('reject requires a note; decision uses the displayed version and blocks double taps', async () => {
  const f = fixture(); await f.start(); const panel = f.panel();
  await panel.click('reject'); assert.equal(f.calls.length, 1);
  assert.match(panel.querySelector('.mobile-review-error').textContent, /修改/);
  let finish; f.setDecision(() => new Promise(resolve => {finish = resolve;}));
  panel.querySelector('textarea').value = 'Please revise';
  const pending = panel.click('reject'); await tick();
  await panel.click('reject'); await f.poll();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].version, '["a","v1",1]');
  assert.equal(f.calls[1].note, 'Please revise');
  finish({ok: true}); await pending; assert.equal(f.panel(), undefined);
});
test('permission failure retains the card and note without reporting success', async () => {
  const f = fixture(); await f.start(); const panel = f.panel();
  panel.querySelector('textarea').value = 'Review note';
  f.setDecision(async () => {throw Error('permission changed');});
  await panel.click('approve');
  assert.equal(f.panel(), panel);
  assert.equal(panel.querySelector('textarea').value, 'Review note');
  assert.match(panel.querySelector('.mobile-review-error').textContent, /permission changed/);
  assert.equal(f.notices.length, 0);
});
test('version changes replace stale controls and completed reviews disappear', async () => {
  const f = fixture(); await f.start(); const old = f.panel();
  f.setPacket({artifactVersionId: 'v2', version: '["a","v2",1]'}); await f.poll();
  assert.notEqual(f.panel(), old);
  f.setPacket({available: false}); await f.poll(); assert.equal(f.panel(), undefined);
});
test('untrusted evidence is escaped and read-only viewers get no decision controls', () => {
  const f = fixture();
  const html = f.context.SoduWorkMobileAcceptance.markup({canDecide: false,
    criteria: [{label: '<script>bad</script>'}], attachments: [{filename: '<img onerror=bad>'}]});
  assert.ok(!html.includes('<script>')); assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('data-action=')); assert.match(html, /&lt;script&gt;/);
});

test('automatic review opens the pinned conversation without claiming a decision', async () => {
  const f = fixture(); await f.start(); const panel = f.panel();
  await panel.click('auto');
  assert.equal(f.calls[1].action, 'auto');
  assert.equal(f.calls[1].version, '["a","v1",1]');
  assert.equal(f.panel(), panel);
  assert.equal(f.notices.length, 0);
});

test('automatic result distinguishes pending approval, rejection and failed review; escapes evidence', () => {
  const render = fixture().context.SoduWorkMobileAcceptance.resultMarkup;
  assert.match(render({result: null}), /正在自动验收/);
  assert.match(render({result: {verdict: 'pending', closed: false}}), /等待其余验收人确认/);
  assert.match(render({result: {verdict: 'approved', closed: true}}), /验收通过/);
  assert.match(render({result: {verdict: 'approved', closed: false}}), /需求待收尾/);
  assert.match(render({result: {checks: [{criterion: 'c1', label: '完整内容', result: 'pass', evidence: '已读取'}]}}), /完整内容：通过/);
  assert.match(render({result: {error: 'No report'}}), /未提交/);
  const html = render({result: {verdict: 'rejected', summary: '<script>x</script>',
    checks: [{criterion: 'c1', result: 'fail', evidence: '<img>'}], rework: {started: true}}});
  assert.match(html, /原 AI 已继续修改/);
  assert.ok(!html.includes('<script>') && !html.includes('<img>'));
});
