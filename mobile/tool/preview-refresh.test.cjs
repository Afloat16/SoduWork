'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, 'preview-refresh.js'), 'utf8');
const oldId = '20261024T101529086Z-8fed6e', newId = '20261026T101529086Z-aabbcc';
const settle = () => new Promise(resolve => setImmediate(resolve));

function page({current = oldId, version = newId, draft = '', frameDraft = '', allowReload = true, language = ''} = {}) {
  const notices = [], events = {};
  const state = {reloads: 0, requests: 0, confirms: 0};
  const element = () => ({style: {}, children: [], events: {}, setAttribute() {},
    append(...items) { this.children.push(...items); },
    addEventListener(event, callback) { this.events[event] = callback; },
    remove() { notices.splice(notices.indexOf(this), 1); },
  });
  const document = {hidden: false, body: {append(node) { notices.push(node); }},
    querySelector() { return current ? {content: current} : null; },
    querySelectorAll(selector) { return selector === 'iframe' ? [{contentDocument: {querySelectorAll() {return [{value: frameDraft}];}}}] : [{value: draft}]; }, createElement: element,
    addEventListener(event, callback) { events[event] = callback; },
  };
  const window = {localStorage: {getItem() { return language; }}, addEventListener(event, callback) { events[event] = callback; },
    setInterval(callback) { events.interval = callback; },
    confirm() { state.confirms++; return allowReload; },
    location: {reload() { state.reloads++; }},
  };
  vm.runInNewContext(source, {document, window, fetch: async (url, options) => {
    state.requests++;
    assert.equal(url, '/__mobile_local__/preview-version');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.cache, 'no-store');
    return {ok: true, json: async () => ({buildId: version})};
  }});
  return {state, notices, events};
}

test('matching preview and production pages do not show updates', async () => {
  const matching = page({version: oldId}), production = page({current: ''});
  await settle();
  assert.equal(matching.notices.length, 0);
  assert.equal(production.state.requests, 0);
});

test('new preview shows an update without reloading or focusing the editor', async () => {
  const view = page();
  await settle();
  assert.equal(view.notices.length, 1);
  assert.equal(view.notices[0].children[0].textContent, '页面已有更新');
  assert.equal(view.state.reloads, 0);
  view.notices[0].children[1].events.click();
  assert.equal(view.state.reloads, 1);
});

test('declining refresh preserves an unsent draft', async () => {
  const view = page({draft: '保留尚未发送的内容', allowReload: false});
  await settle();
  view.notices[0].children[1].events.click();
  assert.equal(view.state.confirms, 1);
  assert.equal(view.state.reloads, 0);
});

test('embedded PC composer draft also requires confirmation before refresh', async () => {
  const view = page({frameDraft: '共享会话里的草稿', allowReload: false});
  await settle();
  view.notices[0].children[1].events.click();
  assert.equal(view.state.confirms, 1);
  assert.equal(view.state.reloads, 0);
});

test('dismissing an update stays dismissed across focus and polling', async () => {
  const view = page();
  await settle();
  view.notices[0].children[2].events.click();
  await view.events.focus();
  await view.events.interval();
  assert.equal(view.notices.length, 0);
  assert.equal(view.state.reloads, 0);
});

test('invalid build identifiers never prompt a refresh', async () => {
  const view = page({version: 'untrusted <markup>'});
  await settle();
  assert.equal(view.notices.length, 0);
  assert.equal(view.state.reloads, 0);
});

test('preview update chrome follows the saved English preference', async () => {
  const view = page({language: '"english"'});
  await settle();
  assert.deepEqual(view.notices[0].children.map(child => child.textContent), ['An update is available', 'Reload', 'Later']);
});
