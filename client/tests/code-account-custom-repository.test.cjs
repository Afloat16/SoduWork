'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Model only HTML/event primitives. The production renderer, bindings, loader,
// save/probe flows and owner/revision guards all execute without replacement.
const decode = text => String(text).replace(/&(quot|#39|lt|gt|amp);/g,
  (_, name) => ({ quot: '"', '#39': "'", lt: '<', gt: '>', amp: '&' })[name]);
const escape = text => String(text).replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
class Element {
  constructor(tag, document, attributes = {}) {
    this.tagName = tag.toLowerCase(); this.document = document; this.attributes = attributes;
    this.children = []; this.listeners = new Map(); this._text = ''; this._value = undefined;
    this.disabled = 'disabled' in attributes;
    this.classList = {
      contains: value => this.className.split(/\s+/).includes(value),
      add: value => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), value])].join(' '); },
      remove: value => { this.className = this.className.split(/\s+/).filter(v => v !== value).join(' '); },
    };
  }
  get id() { return this.attributes.id || ''; }
  set id(value) { this.attributes.id = value; }
  get className() { return this.attributes.class || ''; }
  set className(value) { this.attributes.class = value; }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this._text = String(value); this.children = []; }
  get value() {
    if (this.tagName === 'select') {
      const options = this.querySelectorAll('option');
      return (options.filter(option => 'selected' in option.attributes).at(-1) || options[0])?.value || '';
    }
    return this._value ?? this.attributes.value ?? (this.tagName === 'textarea' ? this.textContent : '');
  }
  set value(value) {
    if (this.tagName === 'select') {
      for (const option of this.querySelectorAll('option')) {
        if (option.value === value) option.attributes.selected = '';
        else delete option.attributes.selected;
      }
    } else this._value = String(value);
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  appendChild(child) { child.parent = this; this.children.push(child); return child; }
  replaceChildren() { this.children = []; this._text = ''; }
  remove() { this.parent.children = this.parent.children.filter(child => child !== this); }
  contains(node) { return node === this || this.children.some(child => child.contains(node)); }
  matches(selector) {
    return selector.split(',').some(part => {
      const s = part.trim();
      if (s.startsWith('#')) return this.id === s.slice(1);
      if (s.startsWith('.')) return this.classList.contains(s.slice(1));
      const match = s.match(/^([\w-]+)?\[([\w-]+)(?:="([^"]*)")?\]$/);
      if (match) return (!match[1] || this.tagName === match[1]) && match[2] in this.attributes &&
        (match[3] === undefined || this.attributes[match[2]] === match[3]);
      return this.tagName === s;
    });
  }
  querySelectorAll(selector) {
    const space = selector.indexOf(' ');
    if (space > 0) return this.querySelectorAll(selector.slice(0, space))
      .flatMap(node => node.querySelectorAll(selector.slice(space + 1)));
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) || []), fn]); }
  dispatch(type) { return Promise.all((this.listeners.get(type) || []).map(fn => fn({ target: this }))); }
  click() { return this.disabled ? Promise.resolve() : this.dispatch('click'); }
  set innerHTML(html) {
    this.replaceChildren(); this._html = html;
    const stack = [this];
    for (const token of html.match(/<[^>]*>|[^<]+/g) || []) {
      if (token.startsWith('</')) { if (stack.length > 1) stack.pop(); continue; }
      if (token.startsWith('<')) {
        const tag = token.match(/^<([\w-]+)/)?.[1];
        if (!tag) continue;
        const attributes = {};
        for (const match of token.slice(tag.length + 1, -1).matchAll(/([\w-]+)(?:="([^"]*)")?/g))
          attributes[match[1]] = decode(match[2] || '');
        const node = stack.at(-1).appendChild(new Element(tag, this.document, attributes));
        if (!['input', 'br', 'hr', 'img', 'meta', 'link'].includes(tag) && !token.endsWith('/>')) stack.push(node);
      } else stack.at(-1)._text += decode(token);
    }
  }
  get innerHTML() { return this._html || ''; }
}

const REPOS = [
  { name: 'First fixture', url: 'https://git.example.test/team/first.git' },
  { name: 'Second fixture', url: 'git@git.example.test:team/second.git' },
];
const tick = () => new Promise(setImmediate);
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function serverData(repos = REPOS) {
  return { git: { name: 'Fixture User', email: 'fixture@example.test', tokenSet: true }, repos };
}

async function fixture(repos = REPOS) {
  const document = { createElement: tag => new Element(tag, document) };
  document.body = new Element('body', document); document.activeElement = document.body;
  document.getElementById = id => document.body.querySelector('#' + id);
  document.querySelector = selector => document.body.querySelector(selector);
  const events = new Map(), calls = { load: [], save: [], probe: [], messages: [] };
  let owner = 'fixture-owner-a', data = serverData(repos);
  const api = {
    taskStorageKey: () => owner,
    myGit: async () => { calls.load.push(owner); return structuredClone(data); },
    saveMyGit: async patch => { calls.save.push(structuredClone(patch)); data.git = { ...data.git, ...patch }; },
    testMyGit: async url => { calls.probe.push(url); return { ok: true, detail: 'Fixture reached' }; },
  };
  const context = vm.createContext({ document, console, esc: escape, SoduWorkAPI: api,
    petSay: message => calls.messages.push(message),
    addEventListener: (name, fn) => events.set(name, fn) });
  context.window = context;
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../components/panels/panels-codeacct.js'), 'utf8'), context);
  const f = { document, context, api, calls,
    get(selector) { return document.body.querySelector(selector); },
    all(selector) { return document.body.querySelectorAll(selector); },
    async click(selector) { const node = this.get(selector); assert.ok(node, 'missing ' + selector); await node.click(); },
    async select(value) { const node = this.get('#caRepo'); assert.ok(node, 'repository select exists'); node.value = value; await node.dispatch('change'); },
    async fill(selector, value) { const node = this.get(selector); assert.ok(node, 'missing ' + selector); node.value = value; await node.dispatch('input'); },
    rerender() { context._caRender(); },
    refresh() { return context._caLoad(); },
    setData(next) { data = structuredClone(next); },
    setOwner(next) { owner = next; events.get('soduwork-device-auth')(); },
    async reopen() { context.closeCodeAcctPanel(); context.openCodeAcctPanel(); await tick(); },
  };
  context.openCodeAcctPanel(); await tick();
  await f.click('[data-caopen="test"]');
  return f;
}

function assertCustom(f, value) {
  assert.ok(f.get('#caUrl'), 'custom repository input remains rendered');
  assert.equal(f.get('#caUrl').value, value);
  if (f.get('#caRepo')) {
    assert.equal(f.get('#caRepo').value, '__custom__');
    assert.equal(f.all('option[selected]').length, 1, 'only the custom option is selected');
  }
}
function assertNoResult(f) { assert.equal(f.get('.ca-test-r'), null, 'stale probe result is not displayed'); }

test('choosing another repository renders an empty input and keeps the custom option selected', async () => {
  const f = await fixture();
  assert.equal(f.get('#caRepo').value, REPOS[0].url);
  assert.equal(f.get('#caUrl'), null);
  await f.select('__custom__');
  assertCustom(f, '');
});

test('without registered repositories a direct input is available and blank tests make no API request', async () => {
  const f = await fixture([]);
  assert.equal(f.get('#caRepo'), null);
  assertCustom(f, '');
  await f.fill('#caUrl', '  \t  ');
  await f.click('#caTest');
  assert.equal(f.calls.probe.length, 0);
  assert.equal(f.calls.save.length, 0);
  assert.equal(f.calls.messages.length, 1);
  assert.ok(f.get('#caUrl'));
});

test('an empty custom input survives render, section navigation, refresh and reopening', async () => {
  const f = await fixture();
  await f.select('__custom__');
  f.rerender(); assertCustom(f, '');
  await f.click('[data-caopen="ssh"]');
  await f.click('[data-caopen="test"]'); assertCustom(f, '');
  await f.refresh(); assertCustom(f, '');
  await f.reopen(); assertCustom(f, '');
});

test('a load started before the custom selection cannot refill an empty draft with the first repository', async () => {
  const f = await fixture(), response = deferred();
  f.api.myGit = () => response.promise;
  const pending = f.refresh();
  await f.select('__custom__');
  response.resolve(serverData());
  await pending;
  assertCustom(f, '');
});

test('saving identity fields does not turn an empty custom repository into a registered repository', async () => {
  const f = await fixture();
  await f.select('__custom__');
  await f.click('[data-caopen="identity"]');
  await f.fill('[data-cf="name"]', 'Updated Fixture');
  await f.click('#caSave');
  assert.deepEqual(f.calls.save, [{ name: 'Updated Fixture' }]);
  await f.click('[data-caopen="test"]');
  assertCustom(f, '');
});

test('a manually cleared address stays custom when the first registered repositories arrive', async () => {
  const f = await fixture([]);
  await f.fill('#caUrl', 'https://git.example.test/temporary.git');
  await f.fill('#caUrl', '');
  f.setData(serverData());
  await f.refresh();
  assertCustom(f, '');
});

test('whitespace in custom mode does not probe or save credentials', async () => {
  const f = await fixture();
  await f.select('__custom__');
  await f.fill('#caUrl', '   \t  ');
  await f.click('#caTest');
  assert.equal(f.calls.probe.length, 0);
  assert.equal(f.calls.save.length, 0);
  f.rerender();
  assertCustom(f, '');
});

for (const url of ['https://git.example.test/another/project.git', 'git@git.example.test:another/project.git']) {
  test('the exact custom repository is passed to the probe: ' + url.split(':')[0], async () => {
    const f = await fixture();
    await f.select('__custom__');
    await f.fill('#caUrl', url);
    await f.click('#caTest');
    assert.deepEqual(f.calls.probe, [url]);
    assertCustom(f, url);
    assert.equal(f.get('.ca-test-r').textContent, 'Fixture reached');
  });
}

test('custom text equal to a registered address stays editable with exactly one selected option', async () => {
  const f = await fixture();
  await f.select('__custom__');
  await f.fill('#caUrl', REPOS[0].url);
  f.rerender(); assertCustom(f, REPOS[0].url);
  await f.click('[data-caopen="token"]');
  await f.click('[data-caopen="test"]');
  assertCustom(f, REPOS[0].url);
});

test('returning to a registered repository uses its URL and repeated custom entries start empty', async () => {
  const f = await fixture();
  for (let attempt = 0; attempt < 3; attempt++) {
    await f.select('__custom__'); assertCustom(f, '');
    await f.fill('#caUrl', 'https://git.example.test/custom-' + attempt + '.git');
    await f.select(REPOS[1].url);
    assert.equal(f.get('#caUrl'), null);
    assert.equal(f.get('#caRepo').value, REPOS[1].url);
    assert.equal(f.all('option[selected]').length, 1);
    await f.click('#caTest');
  }
  assert.deepEqual(f.calls.probe, [REPOS[1].url, REPOS[1].url, REPOS[1].url]);
});

test('custom URL characters are escaped as an input value rather than markup or attributes', async () => {
  const f = await fixture();
  const url = 'https://git.example.test/a?x="><img id="fixture-injected">&q=\'sample\'';
  await f.select('__custom__');
  await f.fill('#caUrl', url);
  f.rerender();
  assertCustom(f, url);
  assert.equal(f.get('#fixture-injected'), null);
  assert.equal(f.get('#caUrl').getAttribute('onfocus'), null);
  assert.equal(f.all('#caUrl').length, 1);
});

test('a pending probe for a previous custom URL cannot replace the new draft with its result', async () => {
  const f = await fixture(), response = deferred();
  f.api.testMyGit = url => { f.calls.probe.push(url); return response.promise; };
  await f.select('__custom__');
  await f.fill('#caUrl', 'https://git.example.test/old.git');
  const pending = f.click('#caTest');
  await tick();
  await f.fill('#caUrl', 'https://git.example.test/new.git');
  response.resolve({ ok: true, detail: 'OLD_PROBE_RESPONSE' });
  await pending;
  assertCustom(f, 'https://git.example.test/new.git');
  assertNoResult(f);
  assert.equal(f.get('#caTest').disabled, false);
});

test('changing mode invalidates an in-flight result even when the final URL is unchanged', async () => {
  const f = await fixture(), response = deferred();
  f.api.testMyGit = () => response.promise;
  const pending = f.click('#caTest');
  await tick();
  await f.select('__custom__');
  await f.fill('#caUrl', REPOS[0].url);
  response.resolve({ ok: true, detail: 'OLD_REVISION_RESPONSE' });
  await pending;
  assertCustom(f, REPOS[0].url);
  assertNoResult(f);
});

test('owner changes clear the custom draft and discard the previous owner probe result', async () => {
  const f = await fixture(), response = deferred();
  f.api.testMyGit = () => response.promise;
  await f.select('__custom__');
  await f.fill('#caUrl', 'https://git.example.test/owner-a/private.git');
  const pending = f.click('#caTest');
  await tick();
  f.setData(serverData([REPOS[1]]));
  f.setOwner('fixture-owner-b'); await tick();
  await f.click('[data-caopen="test"]');
  assert.equal(f.get('#caUrl'), null);
  assert.equal(f.get('#caRepo').value, REPOS[1].url);
  response.resolve({ ok: true, detail: 'OLD_OWNER_RESPONSE' });
  await pending;
  assert.equal(f.get('#caRepo').value, REPOS[1].url);
  assertNoResult(f);
});

test('a previous owner load cannot restore its repository list or custom draft after a switch', async () => {
  const f = await fixture(), response = deferred();
  await f.select('__custom__');
  await f.fill('#caUrl', 'https://git.example.test/owner-a/private.git');
  const currentLoad = f.api.myGit;
  f.api.myGit = () => response.promise;
  const pending = f.refresh();
  f.api.myGit = currentLoad;
  f.setData(serverData([REPOS[1]]));
  f.setOwner('fixture-owner-b'); await tick();
  await f.click('[data-caopen="test"]');
  response.resolve(serverData([REPOS[0]]));
  await pending;
  assert.equal(f.get('#caUrl'), null);
  assert.equal(f.get('#caRepo').value, REPOS[1].url);
  assert.deepEqual(f.all('option').map(option => option.value), [REPOS[1].url, '__custom__']);
});

test('a removed registered repository remains available as a custom address after refresh', async () => {
  const f = await fixture();
  assert.equal(f.get('#caUrl'), null);
  f.setData(serverData([REPOS[1]]));
  await f.refresh();
  assertCustom(f, REPOS[0].url);
  await f.click('#caTest');
  assert.deepEqual(f.calls.probe, [REPOS[0].url]);
});

test('a failed custom probe preserves the draft, unlocks the button and can be retried successfully', async () => {
  const f = await fixture(), response = deferred();
  const url = 'https://git.example.test/retry/project.git';
  let attempt = 0;
  f.api.testMyGit = target => {
    f.calls.probe.push(target);
    return ++attempt === 1 ? response.promise : Promise.resolve({ ok: true, detail: 'Retry reached' });
  };
  await f.select('__custom__');
  await f.fill('#caUrl', url);
  const pending = f.click('#caTest');
  await tick();
  assert.equal(f.get('#caTest').disabled, true);
  response.reject(new Error('Synthetic probe failure'));
  await pending;
  assertCustom(f, url);
  assert.ok(f.get('.ca-test-r').classList.contains('is-bad'));
  assert.equal(f.get('.ca-test-r').textContent, '没测成');
  assert.equal(f.get('#caTest').disabled, false);
  await f.click('#caTest');
  assertCustom(f, url);
  assert.deepEqual(f.calls.probe, [url, url]);
  assert.equal(f.get('.ca-test-r').textContent, 'Retry reached');
  assert.equal(f.get('#caTest').disabled, false);
});

test('a rejected previous probe cannot display its error after the repository mode and URL change', async () => {
  const f = await fixture(), response = deferred();
  f.api.testMyGit = () => response.promise;
  await f.select('__custom__');
  await f.fill('#caUrl', 'https://git.example.test/old-project.git');
  const pending = f.click('#caTest');
  await tick();
  await f.select(REPOS[1].url);
  response.reject(new Error('OLD_FAILURE_MUST_NOT_RENDER'));
  await pending;
  assert.equal(f.get('#caUrl'), null);
  assert.equal(f.get('#caRepo').value, REPOS[1].url);
  assertNoResult(f);
  assert.equal(f.get('#caTest').disabled, false);
});
