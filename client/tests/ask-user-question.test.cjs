'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '../components/panels/ask-user-question.js'), 'utf8');

function fixture() {
  const document = { createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag) };
  const listeners = new Map();
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.ownerDocument = document;
      this.children = [];
      this.dataset = {};
      this.style = {};
      this.events = {};
      this.validity = {};
    }
    get isConnected() { return this === document.body || !!this.parentNode?.isConnected; }
    get value() { return this.currentValue || ''; }
    set value(value) { this.currentValue = String(value).replace(/\r\n/g, '\n'); }
    setAttribute(name, value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    addEventListener(type, fn) { this.events[type] = fn; }
    fire(type, props) { this.events[type]({ target: this, preventDefault() {}, stopPropagation() {}, ...props }); }
    click() { this.fire('click'); }
    dispatchEvent(event) { this.fire(event.type); }
    focus() { document.activeElement = this; }
    getBoundingClientRect() { return this.bounds || { width: 650, height: 210, top: 500, bottom: 620, left: 140 }; }
    closest(selector) { return (selector === '[data-permission-blocked]' ? this.permission : this.blocked) ? this : null; }
    contains(item) { return this.all().includes(item); }
    append(...items) { items.forEach(item => { this.children.push(item); item.parentNode = this; }); }
    replaceChildren(...items) { this.children.slice().forEach(child => child.remove()); this.append(...items); }
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(item => item !== this);
      this.parentNode = null;
    }
    showModal() { this.open = true; }
    close() { this.open = false; this.fire('close'); }
    all() { return [this, ...this.children.flatMap(child => child.all())]; }
  }
  document.body = new Element('body');
  const anchor = new Element('div');
  document.body.append(anchor);
  const window = {
    innerHeight: 700, innerWidth: 900,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: name => listeners.delete(name),
    MutationObserver: class {
      constructor(fn) { listeners.set('mutation', fn); }
      observe() {}
      disconnect() { listeners.delete('mutation'); }
    },
  };
  vm.runInNewContext(script, { document, window, Event });
  const answers = [], cancels = [];
  const ask = (questions, options) => window.SoduWorkQuestions.askUserQuestion({
    anchor, title: 'Test', questions, onAnswer: values => answers.push({ ...values }), onCancel: reason => cancels.push(reason), ...options,
  });
  const find = (name, value) => document.body.all().find(el => el.dataset[name] === value);
  const click = name => find('askAction', name).fire('click');
  return { ask, find, click, answers, cancels, document, window, anchor, listeners,
    dialog: () => find('askUserQuestion', ''), input: key => find('askInput', key),
    option: value => find('askOption', value) };
}

test('one question at a time preserves exact initial text, typed numbers and explicit false through Back', () => {
  const f = fixture();
  const raw = '  A\r\nB  ', unsafe = '"><img onerror=1>';
  const handle = f.ask([
    { key: 'text', type: 'textarea', label: unsafe, required: true },
    { key: 'count', type: 'number', default: 4, required: true },
    { key: 'format', type: 'select', options: [{ value: 'one', label: unsafe }, { value: 'two', label: 'Two', description: unsafe }], default: 'one' },
    { key: 'enabled', type: 'boolean', default: true },
  ], { initialValues: { text: raw, count: 0, extra: 'ignored' }, submitLabel: 'Run' });
  assert.equal(f.dialog().open, true);
  assert.equal(f.dialog().parentNode, f.document.body);
  assert.equal(f.document.activeElement, f.input('text'));
  assert.equal(f.input('count'), undefined);
  assert.equal(f.find('askAction', 'back'), undefined);
  assert.equal(f.dialog().all().find(el => el.id === 'askLabel').textContent, unsafe);
  f.input('text').fire('keydown', { key: 'Enter' });
  assert.ok(f.input('text'));
  f.input('text').value = '';
  f.click('next');
  f.input('text').value = raw;
  f.input('text').fire('input');
  f.click('next');
  assert.equal(f.input('count').value, '0');
  f.input('count').value = '0.5';
  f.input('count').fire('keydown', { key: 'Enter', isComposing: true });
  assert.ok(f.input('count'));
  f.input('count').fire('keydown', { key: 'Enter' });
  assert.equal(f.option('one').children[1].textContent, unsafe);
  const description = f.option('two').children[1].children[0];
  assert.equal(description.textContent, unsafe);
  assert.equal(description.dataset.userContent, '');
  assert.equal(f.option('one')['aria-pressed'], 'true');
  f.dialog().fire('keydown', { key: 'ArrowDown', target: f.option('one') });
  assert.equal(f.document.activeElement, f.option('two'));
  f.dialog().fire('keydown', { key: 'Enter', target: f.option('two') });
  f.click('back');
  assert.equal(f.option('two')['aria-pressed'], 'true');
  f.click('back');
  assert.equal(f.input('count').value, '0.5');
  f.click('next');
  f.dialog().fire('keydown', { key: '2', target: f.option('one') });
  assert.equal(f.find('askAction', 'submit'), undefined);
  const submit = f.option('false');
  submit.fire('click');
  submit.fire('click');
  handle.close();
  assert.deepEqual(f.answers, [{ text: raw, count: 0.5, format: 'two', enabled: false }]);
  assert.equal(f.cancels.length, 0);
  assert.equal(f.dialog(), undefined);
  assert.equal(f.listeners.size, 0);
});

test('invalid choices, whitespace, bad numbers and unchecked required flags block progress', () => {
  const f = fixture();
  f.ask([
    { key: 'content', type: 'text', required: true },
    { key: 'quantity', type: 'number' },
    { key: 'choice', type: 'select', required: true, options: [{ value: 'only', label: 'Only' }] },
    { key: 'confirm', type: 'boolean', required: true },
  ]);
  f.input('content').value = '   ';
  f.input('content').fire('input');
  assert.equal(f.find('askAction', 'next').disabled, true);
  f.input('content').fire('keydown', { key: 'Enter' });
  assert.equal(f.input('content')['aria-invalid'], 'true');
  f.input('content').value = 'ok';
  f.input('content').fire('input');
  assert.equal(f.input('content')['aria-invalid'], undefined);
  f.click('next');
  f.input('quantity').validity.badInput = true;
  f.input('quantity').fire('keydown', { key: 'Enter' });
  assert.equal(f.input('quantity')['aria-invalid'], 'true');
  f.input('quantity').validity.badInput = false;
  f.input('quantity').value = '0';
  f.input('quantity').fire('input');
  f.click('next');
  assert.equal(f.option('only')['aria-pressed'], 'false');
  f.option('only').fire('click');
  f.option('false').fire('click');
  assert.equal(f.answers.length, 0);
  f.option('true').fire('click');
  assert.deepEqual(f.answers, [{ content: 'ok', quantity: 0, choice: 'only', confirm: true }]);
});

test('dismissal always cancels exactly once and stale buttons cannot submit the replacement', () => {
  const question = [{ key: 'goal', type: 'text' }];
  for (const [reason, dismiss] of [
    ['cancel', f => f.click('cancel')], ['cancel', f => f.dialog().fire('keydown', { key: 'Escape' })],
    ['cancel', f => f.dialog().fire('cancel')], ['dismiss', f => f.dialog().close()],
    ['dismiss', (_f, handle) => handle.close()],
    ['dismiss', f => f.listeners.get('soduwork-data-scope-changed')()],
    ['dismiss', f => { f.anchor.remove(); f.listeners.get('mutation')(); }],
    ['dismiss', f => { f.anchor.blocked = true; f.listeners.get('mutation')(); }],
    ['dismiss', f => { f.dialog().remove(); f.listeners.get('mutation')(); }],
    ['dismiss', f => f.ask(question)],
  ]) {
    const f = fixture();
    const handle = f.ask(question);
    const submit = f.find('askAction', 'submit');
    f.dialog().fire('keydown', { key: 'Escape', isComposing: true });
    assert.equal(f.cancels.length, 0);
    dismiss(f, handle);
    submit.fire('click');
    handle.close();
    handle.focus();
    assert.deepEqual(f.cancels, [reason]);
    assert.equal(f.answers.length, 0);
    if (f.dialog()) f.click('cancel');
    assert.equal(f.listeners.size, 0);
  }
});

test('native question option identifiers are preserved without plugin-specific trimming', () => {
  const f = fixture(), id = '  ' + 'option&'.repeat(100);
  const item = { value: id, label: 'Unmodified identifier' };
  const question = { key: 'answer', type: 'select', options: [item], required: true };
  assert.equal(f.ask([{ ...question, options: [item, item] }]), null);
  f.ask([question]);
  f.option(id).fire('click');
  assert.deepEqual(f.answers, [{ answer: id }]);
});

test('a native yes/no question accepts an explicit No while an unanswered required question stays open', () => {
  const f = fixture();
  f.ask([{ key: 'answer', type: 'boolean', required: true }], { allowRequiredFalse: true });
  assert.equal(f.find('askAction', 'submit'), undefined);
  assert.equal(f.answers.length, 0);
  f.option('false').fire('click');
  assert.deepEqual(f.answers, [{ answer: false }]);
});

test('a visible composer anchors the dialog without accepting malformed or detached requests', () => {
  const f = fixture();
  const field = { key: 'goal', type: 'text' };
  assert.equal(f.ask([]), null);
  assert.equal(f.ask([field, field]), null);
  assert.equal(f.ask([{ ...field, type: 'html' }]), null);
  assert.equal(f.ask([{ ...field, type: 'select', options: [] }]), null);
  const handle = f.ask([field]);
  assert.equal(f.dialog().style.top, '258px');
  f.window.innerWidth = 300;
  f.window.innerHeight = 270;
  f.anchor.bounds = { width: 400, height: 60, top: 120, bottom: 180, left: -60 };
  f.listeners.get('resize')();
  assert.equal(f.dialog().style.left, '12px');
  assert.equal(f.dialog().style.width, '276px');
  assert.equal(f.dialog().style.top, '30px');
  handle.close();
  f.anchor.remove();
  assert.equal(f.ask([field]), null);
  assert.equal(f.dialog(), undefined);
});

test('free replies are opt-in, translated and immune to numeric shortcuts while typing', () => {
  const f = fixture();
  const q = { key: 'city', type: 'select', label: 'Which city?', options: [{ value: 'bj', label: 'Beijing' }] };
  f.ask([q]);
  assert.equal(f.input('city'), undefined);
  f.click('cancel');
  f.ask([{ ...q, allowCustom: true }]);
  assert.equal(f.input('city').placeholder, '或自行撰写回复');
  assert.equal(f.find('askAction', 'submit').disabled, true);
  f.input('city').value = 'London 1';
  f.input('city').fire('input');
  f.dialog().fire('keydown', { key: '1', target: f.input('city') });
  assert.equal(f.answers.length, 0);
  f.window.SoduWorkI18n = { translateText: text => ({'或自行撰写回复': 'Write an answer', '发送': 'Send'})[text] || text };
  f.listeners.get('soduwork-locale-change')();
  assert.equal(f.input('city').placeholder, 'Write an answer');
  assert.equal(f.find('askAction', 'submit').textContent, 'Send');
  assert.equal(f.input('city').value, 'London 1');
  f.click('submit');
  assert.deepEqual(f.answers, [{ city: 'London 1' }]);
});

test('Back respects a cleared custom answer without erasing an untouched preset', () => {
  const f = fixture();
  f.ask([
    { key: 'start', type: 'text', default: '开头' },
    { key: 'city', type: 'select', required: true, allowCustom: true, default: 'bj', options: [{ value: 'bj', label: '北京' }] },
    { key: 'end', type: 'text', default: '结尾' },
  ]);
  f.click('next');
  f.click('back');
  f.click('next');
  assert.equal(f.option('bj')['aria-pressed'], 'true');
  f.input('city').value = '杭州';
  f.input('city').fire('input');
  f.click('next');
  f.click('back');
  assert.equal(f.input('city').value, '杭州');
  f.input('city').value = '';
  f.input('city').fire('input');
  f.click('back');
  f.click('next');
  assert.equal(f.input('city').value, '');
  assert.equal(f.option('bj')['aria-pressed'], 'false');
  assert.equal(f.find('askAction', 'next').disabled, true);
  f.option('bj').click();
  f.click('submit');
  assert.deepEqual(f.answers, [{ start: '开头', city: 'bj', end: '结尾' }]);
});

test('changing language keeps the keyboard choice, so Enter answers the visibly focused option', () => {
  const f = fixture();
  f.ask([{ key: 'confirm', type: 'boolean', required: true, default: true }], { allowRequiredFalse: true });
  f.dialog().fire('keydown', { key: 'ArrowDown', target: f.option('true') });
  const focused = f.option('false');
  f.window.SoduWorkI18n = { translateText: text => ({ '是': 'Yes', '否': 'No', '取消': 'Cancel' })[text] || text };
  f.listeners.get('soduwork-locale-change')();
  assert.equal(f.document.activeElement, focused);
  assert.equal(f.option('false').children[1].textContent, 'No');
  assert.equal(f.option('false').tabIndex, 0);
  assert.equal(f.option('true').tabIndex, -1);
  assert.equal(focused.parentNode.dataset.keyboard, '');
  focused.parentNode.fire('pointermove');
  assert.equal(focused.parentNode.dataset.keyboard, undefined);
  f.dialog().fire('keydown', { key: 'Enter', target: f.document.activeElement });
  assert.deepEqual(f.answers, [{ confirm: false }]);
});

test('locale changes retain Chinese composition, selection, action focus and user labels', () => {
  const f = fixture();
  f.ask([
    { key: 'start', type: 'text', default: '开头' },
    { key: 'city', type: 'select', allowCustom: true, options: [{ value: 'custom', label: '发送' }] },
  ]);
  f.click('next');
  const input = f.input('city');
  input.focus();
  input.value = '中文回复';
  input.selectionStart = 1;
  input.selectionEnd = 3;
  input.fire('input', { isComposing: true });
  f.window.SoduWorkI18n = { translateText: text => ({ '取消': 'Cancel', '发送': 'Send', '跳过': 'Skip' })[text] || text };
  const localize = f.listeners.get('soduwork-locale-change');
  localize();
  assert.equal(f.input('city'), input);
  assert.equal(f.document.activeElement, input);
  assert.deepEqual([input.value, input.selectionStart, input.selectionEnd], ['中文回复', 1, 3]);
  assert.equal(f.option('custom').children[1].textContent, '发送');
  assert.equal(f.find('askAction', 'cancel')['aria-label'], 'Cancel');
  assert.equal(f.find('askAction', 'cancel').textContent, '×');
  assert.equal(f.find('askAction', 'skip').textContent, 'Skip');
  input.fire('keydown', { key: 'Enter', isComposing: true });
  assert.deepEqual(f.answers, []);
  for (const action of ['back', 'cancel', 'skip', 'submit']) {
    const button = f.find('askAction', action);
    button.focus();
    localize();
    assert.equal(f.document.activeElement, button);
    assert.equal(button.isConnected, true);
  }
  f.click('submit');
  assert.deepEqual(f.answers, [{ start: '开头', city: '中文回复' }]);
});

test('locale changes translate a visible validation error without dismissing it', () => {
  const f = fixture();
  f.ask([{ key: 'text', type: 'text', required: true, placeholder: '发送' }]);
  f.input('text').fire('keydown', { key: 'Enter' });
  f.window.SoduWorkI18n = { translateText: text => ({ '请先补齐必填内容，再继续。': 'Required', '发送': 'Send' })[text] || text };
  f.listeners.get('soduwork-locale-change')();
  const alert = f.dialog().all().find(el => el.role === 'alert');
  assert.equal(alert.hidden, false);
  assert.equal(alert.textContent, 'Required');
  assert.equal(f.input('text').placeholder, '发送');
  assert.equal(f.input('text')['aria-invalid'], 'true');
});

test('an approval takes focus temporarily and resumes only the still-mounted question', () => {
  const f = fixture(), questions = [
    { key: 'when', type: 'text', default: '本周', required: true },
    { key: 'note', type: 'textarea', required: true },
  ];
  const handle = f.ask(questions);
  f.click('next');
  const dialog = f.dialog(), input = f.input('note');
  input.value = '一半的回答';
  input.fire('input');
  f.anchor.permission = true;
  f.listeners.get('mutation')();
  assert.equal(dialog.open, false);
  f.document.body.focus();
  handle.focus();
  f.click('submit');
  f.click('cancel');
  assert.equal(f.document.activeElement, f.document.body);
  assert.deepEqual([f.answers, f.cancels], [[], []]);
  f.anchor.permission = false;
  f.listeners.get('mutation')();
  dialog.fire('close');
  assert.equal(dialog.open, true);
  assert.equal(f.document.activeElement, input);
  assert.equal(f.input('note').value, '一半的回答');
  f.click('submit');
  assert.deepEqual(f.answers, [{ when: '本周', note: '一半的回答' }]);

  f.ask(questions);
  f.anchor.permission = true;
  f.listeners.get('mutation')();
  f.anchor.remove();
  f.listeners.get('mutation')();
  assert.deepEqual(f.cancels, ['dismiss']);
  assert.equal(f.dialog(), undefined);
  assert.equal(f.listeners.size, 0);
});

test('rejected free text stays editable in its own field and is never submitted by Back', () => {
  const f = fixture();
  f.ask([{ key: 'when', type: 'text', default: '本周' },
    { key: 'city', type: 'select', allowCustom: true, options: [{ value: 'preset', label: '北京' }] }],
    { validateReply: value => value.length > 5000 ? 'Too long' : '' });
  f.click('next');
  f.input('city').value = '字'.repeat(5001);
  f.input('city').fire('input');
  f.click('submit');
  assert.deepEqual(f.answers, []);
  assert.equal(f.document.activeElement, f.input('city'));
  assert.equal(f.input('city').value.length, 5001);
  assert.equal(f.input('city')['aria-invalid'], 'true');
  f.click('back');
  f.click('next');
  assert.equal(f.input('city').value, '');
  f.input('city').value = '字'.repeat(5000);
  f.input('city').fire('input');
  f.click('submit');
  assert.deepEqual(f.answers, [{ when: '本周', city: '字'.repeat(5000) }]);
});

test('skipping removes the optional answer and a required step keeps a cancel action', () => {
  const f = fixture();
  f.ask([{ key: 'note', type: 'text', default: 'note' }, { key: 'n', type: 'text', required: true }]);
  f.click('skip');
  assert.equal(f.find('askAction', 'skip'), undefined);
  assert.ok(f.find('askAction', 'cancel'));
  f.input('n').value = 'answer';
  f.input('n').fire('input');
  f.click('submit');
  assert.deepEqual(f.answers, [{ n: 'answer' }]);
});
