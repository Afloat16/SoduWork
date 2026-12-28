'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const read = name => fs.readFileSync(path.join(__dirname, '../components/panels', name), 'utf8');
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function fixture() {
  const events = new Map(), requests = [], paints = [];
  const g = { setTimeout, clearTimeout, document: {}, addEventListener(name, fn) {
    if (!events.has(name)) events.set(name, []); events.get(name).push(fn);
  }, soduWorkAPI: { conversationSession: { capabilities(options) {
    return new Promise(resolve => requests.push({ options, resolve }));
  } } } };
  g.window = g;
  vm.runInNewContext(read('chat-composer-bindings.js'), g);
  const ctx = { _skillLoadSeq: 0, _sessionOptions: {}, _skillPicker: {
    setLoading() {}, setError(value) { paints.push(value); }, setItems(rows) { paints.push(Array.from(rows, row => row.name)); },
  } };
  const binding = g.ChatComposerBindings.create(ctx);
  return { ctx, binding, requests, paints, emit(name) { for (const fn of events.get(name) || []) fn(); } };
}
function composeFixture() {
  const events = new Map(), requests = [], paints = []; let ctx;
  const g = { setTimeout, clearTimeout, document: { getElementById: () => null },
    addEventListener(name, fn) { events.set(name, fn); },
    ComposeSurface: { create(value) { ctx = value; return { _paintSetup() {}, _restoreComposeDraft() {} }; } },
    ComposeCapabilities: { render() {} },
    soduWorkAPI: { conversationSession: { capabilities(options) {
      return new Promise(resolve => requests.push({ options, resolve }));
    } } } };
  g.window = g; vm.runInNewContext(read('panels-compose.js'), g);
  ctx._skillPicker = { setLoading() {}, setError() {}, setItems(rows) { paints.push(Array.from(rows, row => row.name)); } };
  return { ctx, requests, paints, emit(name) { events.get(name)?.(); } };
}
const result = name => ({ ok: true, skills: [{ name, selectable: true }] });

test('installed-skill invalidation coalesces a trailing current catalog and discards the older response', async () => {
  const f = fixture();
  const initial = f.binding._loadChatSkills(false);
  for (let i = 0; i < 100; i++) f.emit('soduwork:skills-changed');
  assert.equal(f.requests.length, 1, 'one active request must remain bounded');
  f.requests[0].resolve(result('old-builtin')); await initial; await flush();
  assert.equal(f.requests.length, 2, 'successful installation must request a fresh catalog');
  assert.equal(f.requests[1].options.force, true);
  assert.deepEqual(f.paints, [], 'late initial metadata must not overwrite invalidated choices');
  f.requests[1].resolve(result('code-motion-film')); await flush();
  assert.deepEqual(f.paints, [['code-motion-film']]);
});

test('closed chat skill menus defer installation refreshes until opened', async () => {
  const f = fixture();
  f.ctx._skillPicker.invalidate = () => false;
  for (let i = 0; i < 100; i++) f.emit('soduwork:skills-changed');
  assert.equal(f.requests.length, 0);
  const first = f.binding._loadChatSkills(true);
  f.requests[0].resolve(result('installed')); await first;
  assert.deepEqual(f.paints, [['installed']]);
});

test('account changes clear old catalog and fence its pending response without creating an extra burst', async () => {
  const f = fixture();
  const first = f.binding._loadChatSkills();
  f.emit('soduwork-data-scope-changed');
  assert.deepEqual(f.paints, [[]]);
  f.requests[0].resolve(result('private-account-a')); await first; await flush();
  assert.equal(f.requests.length, 2);
  f.requests[1].resolve(result('private-account-b')); await flush();
  assert.deepEqual(f.paints, [[], ['private-account-b']]);
});

test('closing the old composer prevents a queued refresh from repainting a replaced picker', async () => {
  const f = fixture();
  const first = f.binding._loadChatSkills();
  f.emit('soduwork:skills-changed');
  f.ctx._skillPicker = null; f.ctx._skillLoadSeq++;
  f.requests[0].resolve(result('old')); await first; await flush();
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.paints, []);
});

test('the starter refreshes a same-model catalog without re-enabling deselected tool capabilities', async () => {
  const f = composeFixture();
  const first = f.ctx._loadCapabilities();
  const tool = { id: 'browser', selectable: true, deviceGranted: true, selected: true };
  f.requests[0].resolve({ ...result('builtin'), items: [tool] }); await first;
  f.ctx._pickedCapabilities.clear();
  f.emit('soduwork:skills-changed');
  for (let i = 0; i < 100; i++) f.emit('soduwork:skills-changed');
  assert.equal(f.requests.length, 2);
  f.requests[1].resolve({ ...result('old'), items: [tool] }); await flush();
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.paints, [['builtin']]);
  f.requests[2].resolve({ ...result('code-motion-film'), items: [tool] }); await flush();
  assert.deepEqual(f.paints, [['builtin'], ['code-motion-film']]);
  assert.equal(f.ctx._pickedCapabilities.size, 0, 'catalog refresh must preserve the user tool selection');
});

test('the starter fences account A to B to A replies even when model and runtime keys are identical', async () => {
  const f = composeFixture();
  const first = f.ctx._loadCapabilities();
  f.emit('soduwork-data-scope-changed'); f.emit('soduwork-data-scope-changed');
  f.requests[0].resolve(result('stale-a')); await first; await flush();
  assert.equal(f.requests.length, 2);
  f.requests[1].resolve(result('current-a')); await flush();
  assert.deepEqual(f.paints, [[], [], ['current-a']]);
});

test('opening a stale menu refreshes once while typing and fresh reopen remain local', () => {
  let now = 100000, refreshed = 0;
  function element() {
    const classes = new Set(), listeners = new Map();
    return { value: '', selectionStart: 0, children: [], style: {}, scrollHeight: 1,
      classList: { add: x => classes.add(x), remove: x => classes.delete(x), contains: x => classes.has(x), toggle() {} },
      setAttribute() {}, removeAttribute() {}, appendChild(node) { this.children.push(node); },
      addEventListener(name, fn) { listeners.set(name, fn); }, emit(name) { listeners.get(name)?.(); } };
  }
  const g = { document: { createElement: element, addEventListener() {} },
    localStorage: { getItem: () => null }, Date: { now: () => now } };
  g.window = g;
  for (const file of ['compose-candidate-navigation.js', 'panels-compose-skills.js']) vm.runInNewContext(read(file), g);
  const input = element(), host = element();
  const picker = g.ComposeSkills.create({ input, host, onRefresh() { refreshed++; picker.setLoading(true); } });
  picker.setItems([{ name: 'builtin', selectable: true }]); picker.restore(['kept-draft']);
  now += 30001;
  input.value = '#'; input.selectionStart = 1; input.emit('input');
  for (let i = 0; i < 1000; i++) { input.value = '#code'; input.selectionStart = 5; input.emit('input'); }
  assert.equal(refreshed, 1);
  picker.setItems([{ name: 'code-motion-film', selectable: true }]);
  assert.match(host.children[1].innerHTML, /code-motion-film/);
  picker.close(); input.emit('input'); assert.equal(refreshed, 1);
  assert.deepEqual(Array.from(picker.selected()), ['kept-draft']);
});

function apiFixture() {
  let user = 'alice', sessionVersion = 0; const values = new Map([['soduwork_work_hub_url', 'http://fixture.invalid']]);
  const events = new Map(), notifications = [], calls = [];
  const f = { fetch: async () => new Response('{"ok":true}'), calls, notifications };
  class Event { constructor(type) { this.type = type; } }
  const g = { CustomEvent: Event, addEventListener(name, fn) { events.set(name, fn); },
    dispatchEvent(event) { notifications.push(event.type); events.get(event.type)?.(event); },
    soduWorkAPI: { deviceAuthBootstrap: async () => ({ ok: true, stored: true, clientId: 'device-1',
      user: { id: user }, session: 'session-' + user + '-' + ++sessionVersion, expiresIn: 1800 }) } };
  vm.runInNewContext(require('./renderer-source.cjs').readFileSync(path.join(__dirname, '../api.js'), 'utf8'), {
    window: g, User: { id: 'device-1' }, navigator: { platform: 'test' }, CustomEvent: Event,
    localStorage: { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, String(v)), removeItem: k => values.delete(k) },
    fetch: async (url, options) => { calls.push({ url, options }); return f.fetch(url, options); },
    URL, URLSearchParams, FormData, Blob, File, Response, AbortController,
    console: { log() {}, error() {} }, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0,
  });
  f.api = g.SoduWorkAPI; f.bridge = g.soduWorkAPI;
  f.signIn = async next => { user = next; await f.api.registerClient(); };
  return f;
}
const mutations = [
  a => a.deleteMySkill('code-motion-film', 'checksum'), a => a.setMySkills(['code-motion-film']),
  a => a.refreshMySkills()];

test('strict skill reads preserve authoritative identity and propagate lookup failures', async () => {
  const f = apiFixture(); await f.signIn('alice');
  const catalog = { skills: [{ name: 'fixture', scope: 'personal', checksum: 'a'.repeat(64), enabled: true }], enabled: ['fixture'] };
  f.fetch = async () => Response.json(catalog);
  assert.deepEqual(JSON.parse(JSON.stringify(await f.api.mySkills({ strict: true }))), catalog);
  f.fetch = async () => new Response('{"detail":"catalog unavailable"}', { status: 503 });
  await assert.rejects(f.api.mySkills({ strict: true }), error => error.status === 503);
  assert.deepEqual(Array.from((await f.api.mySkills()).skills), []);
  f.fetch = async () => { throw new Error('Network unavailable'); };
  await assert.rejects(f.api.mySkills({ strict: true }), /Network unavailable/);
});

test('strict skill reads reject malformed catalogs instead of reporting no installation', async () => {
  const f = apiFixture(); await f.signIn('alice');
  for (const payload of [null, {}, { skills: null }, { skills: {} }]) {
    f.fetch = async () => Response.json(payload);
    await assert.rejects(f.api.mySkills({ strict: true }), /技能目录/);
  }
});

test('strict skill reads reject responses after account changes including returning to the original account', async () => {
  for (const returnToA of [false, true]) {
    const f = apiFixture(); await f.signIn('alice');
    let complete; f.fetch = () => new Promise(resolve => { complete = resolve; });
    const pending = f.api.mySkills({ strict: true }); await flush();
    await f.signIn('bob'); if (returnToA) await f.signIn('alice');
    complete(Response.json({ skills: [{ name: 'stale-private-skill', enabled: true }] }));
    await assert.rejects(pending, error => error.code === 'STALE_TASK_SCOPE');
  }
});

test('successful skill mutations notify mounted pickers; failed and silent refresh requests do not', async () => {
  const f = apiFixture(); await f.signIn('alice'); f.notifications.length = 0;
  for (const mutate of mutations) await mutate(f.api);
  assert.equal(f.notifications.filter(x => x === 'soduwork:skills-changed').length, mutations.length);
  await f.api.refreshMySkills({ notify: false });
  assert.equal(f.notifications.filter(x => x === 'soduwork:skills-changed').length, mutations.length);
  f.fetch = async () => new Response('{"detail":"denied"}', { status: 403 });
  for (const mutate of mutations) await assert.rejects(mutate(f.api));
  assert.equal(f.notifications.filter(x => x === 'soduwork:skills-changed').length, mutations.length);
});

test('account changes cancel skill mutations and reject late success even after returning to the original account', async () => {
  for (const returnToA of [false, true]) for (const mutate of mutations) {
    const f = apiFixture(); await f.signIn('alice');
    let complete; f.fetch = () => new Promise(resolve => { complete = resolve; });
    const pending = mutate(f.api); await flush();
    const rejected = assert.rejects(pending, { code: 'STALE_TASK_SCOPE' });
    const signal = f.calls[0].options.signal;
    assert.equal(signal.aborted, false);
    await f.signIn('bob'); if (returnToA) await f.signIn('alice');
    assert.equal(signal.aborted, true);
    f.notifications.length = 0;
    complete(new Response('{"ok":true}'));
    await rejected;
    assert.equal(f.calls.length, 1, 'an old mutation cannot replay under the new login');
    assert.equal(f.notifications.includes('soduwork:skills-changed'), false);
  }
});

test('same-account session renewal preserves pending skill mutations and their single notification', async () => {
  for (const mutate of mutations) {
    const f = apiFixture(); await f.signIn('alice');
    let complete; f.fetch = () => new Promise(resolve => { complete = resolve; });
    const pending = mutate(f.api); await flush();
    const signal = f.calls[0].options.signal;
    await f.signIn('alice');
    assert.equal(signal.aborted, false, 'renewing the same account must not cancel its request');
    f.notifications.length = 0;
    complete(new Response('{"ok":true}'));
    assert.equal((await pending).ok, true);
    assert.equal(f.calls.length, 1);
    assert.equal(f.notifications.filter(type => type === 'soduwork:skills-changed').length, 1);
  }
});

test('local skill reads and writes reject results from a previous login without network fallback', async () => {
  for (const operation of [
    api => api.createMySkill({ name: 'example' }),
    api => api.importMySkill(new File(['private skill'], 'fixture.skill'), 'reviewed'),
    api => api.preflightMySkill(new File(['private skill'], 'fixture.skill')),
    api => api.previewSkillContent(new File(['private skill'], 'fixture.skill'), 'SKILL.md', 0),
    api => api.deleteMySkill('example', 'reviewed', true),
  ]) {
    const f = apiFixture(); await f.signIn('alice');
    let complete;
    f.bridge.personalSkill = () => new Promise(resolve => { complete = resolve; });
    const pending = operation(f.api);
    await new Promise(resolve => setImmediate(resolve));
    await f.signIn('bob'); await f.signIn('alice'); f.notifications.length = 0;
    complete({ ok: true });
    await assert.rejects(pending, error => error.code === 'STALE_TASK_SCOPE');
    assert.equal(f.notifications.includes('soduwork:skills-changed'), false);
    assert.equal(f.calls.length, 0);
  }
});

test('device-only skills stay local during catalog merge and mixed selection changes', async () => {
  const f = apiFixture(); await f.signIn('alice');
  const local = { name: 'private', scope: 'personal', deviceOnly: true, enabled: true };
  const company = { name: 'shared', scope: 'company', enabled: true };
  const changes = [];
  f.bridge.personalSkill = async (action, body) => {
    if (action === 'list') return { skills: [local, { ...local, name: 'shared' }] };
    changes.push([action, Array.from(body.names || [])]);
    return { ok: true };
  };
  f.fetch = async () => Response.json({ skills: [company] });
  const catalog = await f.api.capabilityCatalog();
  assert.deepEqual(Array.from(catalog.skills, row => row.name), ['private', 'shared']);
  assert.equal(catalog.skills[1].scope, 'company');
  f.calls.length = f.notifications.length = 0;
  await f.api.setMySkills(['shared'], catalog.skills);
  assert.deepEqual(changes, [['enable', []]]);
  assert.equal(f.calls.length, 0);
  await f.api.setMySkills(['private'], catalog.skills);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(JSON.parse(f.calls[0].options.body), { enabled: [] });
  await f.api.createMySkill({ name: 'new' });
  await f.api.importMySkill(new File(['fixture'], 'fixture.skill'), 'reviewed');
  assert.equal(f.notifications.filter(type => type === 'soduwork:skills-changed').length, 4);
});

test('editing a company skill preserves the Hub preference hidden by a local replacement', async () => {
  const f = apiFixture(); await f.signIn('alice');
  const local = { scope: 'personal', deviceOnly: true, enabled: false };
  f.bridge.personalSkill = async () => ({ skills: [
    { ...local, name: 'old' }, { ...local, name: 'private', enabled: true },
  ] });
  f.fetch = async () => Response.json({ skills: [
    { name: 'old', scope: 'personal', enabled: true },
    { name: 'company', scope: 'company', enabled: false },
  ] });
  const catalog = await f.api.capabilityCatalog();
  f.calls.length = 0;
  f.fetch = async () => Response.json({ enabled: ['old', 'company'] });
  const saved = await f.api.setMySkills(['company', 'private'], catalog.skills);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(JSON.parse(f.calls[0].options.body), { enabled: ['company', 'old'] });
  assert.deepEqual(Array.from(saved.enabled), ['company', 'private']);
});

test('an offline directory can still list local packages without masking an authorization failure', async () => {
  const f = apiFixture(); await f.signIn('alice');
  f.bridge.personalSkill = async () => ({ skills: [{ name: 'local', deviceOnly: true }] });
  f.fetch = async () => { throw new TypeError('offline'); };
  const offline = await f.api.capabilityCatalog();
  assert.equal(offline.skills[0].name, 'local');
  assert.equal(offline.companyUnavailable, true);
  f.fetch = async () => new Response('{}', { status: 403 });
  await assert.rejects(f.api.capabilityCatalog(), { status: 403 });
});

test('a replacement conversation picker gets the coalesced catalog after the old view closes', async () => {
  const f = fixture(); const first = f.binding._loadChatSkills();
  f.ctx._skillLoadSeq++;
  const fresh = [];
  f.ctx._skillPicker = { setLoading() {}, setError() {}, setItems: rows => fresh.push(Array.from(rows, row => row.name)) };
  f.binding._loadChatSkills(); f.requests[0].resolve(result('old'));
  await first; await flush(); assert.equal(f.requests.length, 2);
  f.requests[1].resolve(result('current')); await flush();
  assert.deepEqual(f.paints, []); assert.deepEqual(fresh, [['current']]);
});
