'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');

function fixture() {
  const text = {}, button = { dataset: {}, addEventListener(_name, handler) { this.click = handler; } };
  const notice = { querySelector: tag => tag === 'span' ? text : button };
  const state = { runtime: { ok: true }, model: 'empty', location: 'local' };
  const opened = [], checks = [];
  const context = {
    ComposeRuntime: { availability: () => state.runtime, location: () => state.location,
      refreshAccess: () => checks.push('runtime') },
    ComposeModelPicker: { modelReadiness: () => state.model,
      refresh: force => checks.push(['models', force]) },
    document: { getElementById: id => ({ click: () => opened.push(id) }) },
    WorkspaceHost: { open: name => opened.push(name) },
  };
  context.window = context;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../components/panels/first-chat-readiness.js'), 'utf8'), context);
  const api = context.FirstChatReadiness;
  api.bind({ querySelector: () => notice });
  return { state, api, button, checks, opened, notice, click: () => button.click({ currentTarget: button }) };
}

test('local checks direct missing selections to settings and block sending until resolved', () => {
  const { api, state, notice, opened, click } = fixture();
  assert.equal(api.canStart(), false);
  click();
  state.model = 'choose'; api.paint();
  assert.equal(api.canStart(), false);
  click();
  state.runtime = { ok: false }; state.model = 'ready'; api.paint();
  assert.equal(api.canStart(), false);
  click();
  assert.deepEqual(opened, ['models', 'cpModelBtn', 'agents']);
  state.runtime = { ok: true }; api.paint();
  assert.equal(notice.hidden, true);
  assert.equal(api.canStart(), true);
});

test('uncertain checks allow native defaults and offer a retry without a desktop account', () => {
  const { api, state, button, notice, checks, click } = fixture();
  state.runtime = { ok: false, checking: true }; state.model = 'checking'; api.paint();
  assert.equal(api.canStart(), true);
  assert.equal(notice.hidden, true);
  state.runtime = { ok: false, unverified: true }; state.model = 'native'; api.paint();
  assert.equal(button.dataset.action, 'retry');
  assert.equal(api.canStart(), true);
  click();
  assert.deepEqual(checks, ['runtime', ['models', true]]);
  state.runtime = { ok: true }; state.model = 'unknown'; api.paint();
  assert.equal(button.dataset.action, 'retry');
  assert.equal(api.canStart(), true);
});

test('an unavailable cloud runtime does not direct users to local settings', () => {
  const { api, state, notice } = fixture();
  state.location = 'cloud'; state.runtime = { ok: false }; state.model = 'ready'; api.paint();
  assert.equal(api.canStart(), false);
  assert.equal(notice.hidden, true);
});
