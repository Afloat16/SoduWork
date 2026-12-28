'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require('../components/workspace/global-search-core');
const nativeSearch = require('../main/conversation/search.cjs');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

test('keywords rank exact titles, prefixes and body matches; snippets preserve text safely', () => {
  const rows = core.rank([{ id: 'body', text: 'release notes', title: 'Other' }, { id: 'prefix', title: 'Release notes' }, { id: 'exact', title: 'release' }], 'release');
  assert.deepEqual(rows.map(row => row.id), ['exact', 'prefix', 'body']);
  assert.equal(core.match({ title: '版本更新', text: '中英文说明' }, '版本 英文') >= 0, true);
  assert.equal(core.match({ title: '其他' }, '版本'), -1);
  assert.match(core.snippet('x'.repeat(200) + 'release notes', 'release'), /^…x+release notes$/);
  assert.equal(core.rank([{ id: 'old', at: 1 }, { id: 'new', at: 2 }], '')[0].id, 'new');
});

test('sources settle independently and expose failures instead of empty success', async () => {
  const pending = deferred(), updates = [];
  const search = core.create({ scope: () => 'a', update: value => updates.push(value), sources: [
    { id: 'slow', categories: ['chats'], load: () => pending.promise },
    { id: 'fast', categories: ['tasks'], load: async () => ({ rows: [{ id: 'fast', title: 'hit' }] }) },
    { id: 'failed', categories: ['library'], load: async () => { throw Error('offline'); } },
  ] });
  const complete = search.search('hit'); await new Promise(resolve => setImmediate(resolve));
  assert.equal(updates.at(-1).rows[0].id, 'fast');
  assert.equal(updates.at(-1).sources.slow.status, 'loading');
  assert.equal(updates.at(-1).sources.failed.status, 'error');
  pending.resolve({ rows: [] }); await complete;
  assert.equal(updates.at(-1).sources.slow.status, 'ready');
});

test('late queries, account changes and modal cancellation cannot restore stale results', async () => {
  for (const reason of ['query', 'account', 'close']) {
    let owner = 'a'; const pending = deferred(), updates = [];
    const search = core.create({ scope: () => owner, update: value => updates.push(value), sources: [{ id: 'one', categories: ['chats'], load: q => q === 'old' ? pending.promise : { rows: [{ id: 'new', title: 'new' }] } }] });
    const old = search.search('old'); await Promise.resolve();
    if (reason === 'query') await search.search('new');
    else if (reason === 'account') owner = 'b';
    else search.cancel();
    const count = updates.length; pending.resolve({ rows: [{ id: 'old', title: 'old' }] }); await old;
    assert.equal(updates.length, count, reason);
    assert.equal(updates.some(value => value.rows.some(row => row.id === 'old')), false);
  }
});

test('timeout, denied permission and incomplete sources have distinct statuses', async () => {
  let result;
  const search = core.create({ scope: () => 'a', timeout: 10, update: value => { result = value; }, sources: [
    { id: 'timeout', categories: ['chats'], load: () => new Promise(() => {}) },
    { id: 'denied', categories: ['tasks'], load: () => { throw Object.assign(Error('denied'), { status: 403 }); } },
    { id: 'partial', categories: ['plugins'], load: () => ({ rows: [{ id: 'one', title: 'Plugin' }], partial: true }) },
  ] });
  await search.search('');
  assert.equal(result.sources.timeout.status, 'error'); assert.equal(result.sources.denied.status, 'denied');
  assert.equal(result.sources.partial.status, 'partial');
});

test('cached titles render synchronously and progress does not wait for a slow body source', async () => {
  const pending = deferred(), updates = [];
  let progress;
  const service = core.create({ scope: () => 'a', update: value => updates.push(value), sources: [{
    id: 'chats', categories: ['chats'], peek: () => ({ rows: [{ type: 'chats', id: 'one', title: 'needle title' }] }),
    load: (_query, _current, publish) => { progress = publish; return pending.promise; },
  }] });
  service.preview('needle');
  assert.equal(updates.at(-1).rows[0].title, 'needle title');
  const running = service.search('needle'); await Promise.resolve();
  progress({ rows: [{ type: 'chats', id: 'one', title: 'needle title', text: 'body result' }] });
  assert.equal(updates.at(-1).rows.length, 1); assert.equal(updates.at(-1).rows[0].text, 'body result');
  assert.equal(updates.at(-1).sources.chats.status, 'loading');
  service.preview('other'); const count = updates.length;
  progress({ rows: [{ id: 'stale', title: 'other' }] });
  pending.resolve({ rows: [{ id: 'stale', title: 'other' }] }); await running;
  assert.equal(updates.length, count);
});

test('metadata cache shares in-flight reads, expires, and fences scope changes and explicit invalidation', async () => {
  let owner = 'a', now = 1, calls = 0;
  const cache = core.createCache({ scope: () => owner, clock: () => now, ttl: 10, maxEntries: 2 });
  const pending = deferred(), loader = () => { calls++; return pending.promise; };
  const first = cache.load('list', loader), second = cache.load('list', loader);
  pending.resolve(['one']); assert.deepEqual(await first, ['one']); await second;
  assert.equal(calls, 1); assert.deepEqual(cache.peek('list'), ['one']);
  await cache.load('list', () => { throw Error('unneeded'); });
  now = 12; assert.equal(cache.peek('list'), undefined);
  assert.deepEqual(await cache.load('list', () => ['updated']), ['updated']);
  owner = 'b'; assert.equal(cache.peek('list'), undefined);
  const late = deferred(), old = cache.load('late', () => late.promise);
  cache.clear(); late.resolve(['private']); await assert.rejects(old, /STALE_SEARCH_SCOPE/);
  assert.equal(cache.peek('late'), undefined);
  await assert.rejects(cache.load('failure', () => { throw Error('offline'); }), /offline/);
  assert.deepEqual(await cache.load('failure', () => ['recovered']), ['recovered']);
});

function nativeFixture(rows, read, extra = {}) {
  let owner = 'a';
  const access = { actor: () => ({ owner }), assertCurrent(_app, captured) { if (owner !== captured.owner) throw Error('switched'); },
    assertOwner(_app, id) { if (id === 'other-user') throw Error('denied'); } };
  return { search: nativeSearch.create({ app: { getPath: () => path.join(__dirname, 'not-created-search-fixture') },
    session: { history: async () => ({ ok: true, chats: rows }) }, access, read, ...extra }), switchAccount: () => { owner = 'b'; } };
}
test('native search filters ownership, reads paged local text and never fetches cloud bodies', async () => {
  const reads = [];
  const fixture = nativeFixture([{ id: 'title', title: 'release' }, { id: 'body', title: 'Other' }, { id: 'cloud', cloud: true, title: 'Remote' }, { id: 'other-user', title: 'release secret' }], async (_method, p) => {
    reads.push(p.id);
    return p.offset ? { format: 'messages', items: [{ text: 'release body' }], nextOffset: null } : { format: 'messages', items: [{ text: 'hello' }], nextOffset: 1 };
  });
  const result = await fixture.search.search('release');
  assert.deepEqual(result.chats.map(row => row.id).sort(), ['body', 'title']);
  assert.equal(result.chats.find(row => row.id === 'body').messageIndex, 1);
  assert.equal(result.partial, true); assert.deepEqual(reads, ['body', 'body']);
});
test('native searches are fenced across account switches and superseding queries', async () => {
  for (const change of ['account', 'cancel', 'new-query']) {
    const pending = deferred(), fixture = nativeFixture([{ id: 'body', title: 'Title' }], async () => pending.promise);
    const result = fixture.search.search('needle'); await new Promise(resolve => setImmediate(resolve));
    if (change === 'account') fixture.switchAccount();
    else if (change === 'cancel') fixture.search.cancel();
    else await fixture.search.search('Title');
    pending.resolve({ format: 'messages', items: [{ text: 'needle' }], nextOffset: null });
    await assert.rejects(result, /switched|SEARCH_CANCELLED/);
  }
});
test('native read errors and pagination limits return partial coverage, not fabricated matches', async () => {
  const fixture = nativeFixture([{ id: 'failed', title: 'Fail' }, { id: 'huge', title: 'Huge' }], async (_method, p) => {
    if (p.id === 'failed') throw Error('unreadable');
    return { format: 'messages', items: [{ text: 'other' }], nextOffset: p.offset + 1 };
  }, { maxPages: 2 });
  const result = await fixture.search.search('needle');
  assert.equal(result.chats.length, 0); assert.equal(result.partial, true);
});
test('native search bounds returned body excerpts while preserving a multi-keyword match', async () => {
  const fixture = nativeFixture([{ id: 'body', title: 'Other' }], async () => ({ format: 'messages', items: [{ text: 'alpha ' + 'x'.repeat(5000) + ' omega' }], nextOffset: null }));
  const result = await fixture.search.search('alpha omega');
  assert.equal(result.chats.length, 1); assert.ok(result.chats[0].text.length <= 362);
  assert.equal(core.rank(result.chats, 'alpha omega').length, 1);
});
test('native body pages are reused only for a current archive revision and account', async () => {
  const row = { id: 'archive', title: 'Chat', path: path.join(__dirname, 'archive.jsonl'), count: 2, at: 100 };
  let calls = 0, text = 'alpha beta';
  const fixture = nativeFixture([row], async () => { calls++; return { format: 'messages', items: [{ text }], nextOffset: null }; });
  await fixture.search.search('alpha'); await fixture.search.search('beta'); assert.equal(calls, 1);
  row.count++; text = 'gamma';
  assert.equal((await fixture.search.search('alpha')).chats.length, 0); assert.equal(calls, 2);
  fixture.switchAccount(); await fixture.search.search('gamma'); assert.equal(calls, 3);
  fixture.search.dispose(); await fixture.search.search('gamma'); assert.equal(calls, 4);
});
test('uncached native bodies need no serialization and cached pages respect their byte limit', async () => {
  let reads = 0;
  const uncached = nativeFixture([{ id: 'no-path', title: '代码' }], async () => ({
    format: 'messages', items: [{ text: 'Release Notes' }], toJSON() { throw Error('uncached page serialized'); },
  }));
  assert.equal((await uncached.search.search('码 leaSE')).chats[0].messageIndex, 0);
  const small = nativeFixture([{ id: 'a', path: __filename, at: 1, count: 1 }], async () => {
    reads++;
    return { format: 'messages', items: [{ text: 'a'.repeat(1024) }] };
  }, { maxCacheBytes: 32 });
  await small.search.search('one'); await small.search.search('two');
  assert.equal(reads, 2);
});
test('local search adapter reads actual archives without a Runner or agent process', async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'soduwork-fast-search-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, local = nativeSearch.localSession(require('../main/pi-session/session'));
  const directory = path.join(require('../main/pi-session/model-config').agentDir(app), 'sessions', 'fixture');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'fixture.jsonl'), [
    { type: 'session', id: 'local-fast-search', timestamp: new Date().toISOString(), cwd: root },
    { type: 'message', id: 'one', message: { role: 'user', content: [{ type: 'text', text: 'A question' }], timestamp: Date.now() } },
    { type: 'message', id: 'two', message: { role: 'assistant', content: [{ type: 'text', text: 'needle from local archive' }], timestamp: Date.now() } },
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const access = { actor: () => ({ owner: 'fixture' }), assertCurrent() {}, assertOwner() {} };
  const reader = require('../main/app-readonly-history.cjs').create({ app, session: local, access });
  let reads = 0;
  const service = nativeSearch.create({ app, session: local, access, read: (...args) => { reads++; return reader(...args); } });
  const firstAt = performance.now();
  const result = await service.search('needle');
  const firstMs = performance.now() - firstAt, secondAt = performance.now();
  await service.search('archive');
  const nextMs = performance.now() - secondAt;
  assert.equal(reads, 1);
  t.diagnostic(JSON.stringify({ localFixtureColdMs: Math.round(firstMs), localFixtureWarmMs: Math.round(nextMs), bodyReadsForTwoQueries: reads }));
  assert.equal(result.chats.length, 1); assert.equal(result.chats[0].id, 'local-fast-search');
  assert.match(result.chats[0].text, /local archive/);
});
test('native search reads an actual JSONL archive through the existing safe reader', async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'soduwork-search-archive-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'pi-agent', 'sessions', 'project', 'fixture.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    { type: 'session', id: 'real-archive' },
    { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '普通问题' }] } },
    { type: 'message', id: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: '实际存档中的 release 中文说明' }] } },
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const app = { getPath: () => root }, access = { actor: () => ({ owner: 'fixture' }), assertCurrent() {}, assertOwner() {} };
  const session = { history: async () => ({ ok: true, chats: [{ id: 'real-archive', title: 'Chat' }] }),
    archivedConversation: async () => ({ id: 'real-archive' }), historyEntry: async () => ({ ok: true, entry: { path: file } }) };
  const read = require('../main/app-readonly-history.cjs').create({ app, session, access });
  const service = nativeSearch.create({ app, session, access, read });
  const result = await service.search('release 中文');
  assert.equal(result.chats.length, 1); assert.equal(result.partial, false);
  assert.match(result.chats[0].text, /实际存档/);
  session.historyEntry = async () => ({ ok: true, entry: { path: path.join(root, 'outside.jsonl') } });
  fs.writeFileSync(path.join(root, 'outside.jsonl'), fs.readFileSync(file));
  const blocked = await service.search('release');
  assert.equal(blocked.chats.length, 0); assert.equal(blocked.partial, true);
});

test('desktop search shares local task transcripts across accounts and excludes foreign cloud titles', async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'soduwork-search-two-accounts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root };
  const { identity } = require('./helpers/platform-session-fixture.cjs');
  let current = identity('two');
  const creator = { account: 'one', hub: current.hub };
  t.mock.method(require('../main/conversation/requirement-context'), 'cachedIdentity', () => current);
  t.mock.method(require('../main/app-menu-info.cjs'), 'createTrustedWindow', () => () => true);
  const bridge = require('../main/agent-runtime/pi-session-bridge');
  const dir = path.join(root, 'pi-agent', 'sessions', 'project');
  fs.mkdirSync(dir, { recursive: true });
  const ordinary = { id: 'ordinary', path: path.join(dir, 'ordinary.jsonl'), adapterId: 'pi', title: 'Notes',
    creator, localReplica: true, count: 1, at: 1 };
  const task = { ...ordinary, id: 'local-task', title: 'two-account fixture', taskId: 'requirement',
    path: path.join(dir, 'local-task.jsonl') };
  const cloud = { id: 'other-cloud', creator, title: 'two-account fixture', cloud: true, remoteProjection: true,
    owner: 'foreign', taskId: 'remote-task', ref: 'foreign-ref' };
  const rows = [ordinary, task, cloud];
  fs.writeFileSync(ordinary.path, [JSON.stringify({ type: 'session', id: ordinary.id }),
    JSON.stringify({ type: 'message', message: { role: 'user', content: 'two-account fixture' } })].join('\n') + '\n');
  t.mock.method(bridge, 'history', async () => ({ ok: true, chats: rows }));
  t.mock.method(bridge, 'indexedHistoryRow', async id => rows.find(row => row.id === id));
  const handlers = {}, sender = { id: 17, once() {}, isDestroyed: () => false };
  nativeSearch.install({ app, ipcMain: { handle: (name, fn) => { handlers[name] = fn; }, on() {} } });
  for (const actor of [current, null]) {
    current = actor;
    const results = await handlers['conversation-search']({ sender }, 'two-account fixture');
    assert.deepEqual(results.chats.map(hit => hit.id).sort(), [task.id, ordinary.id]);
    assert.equal(results.chats.find(hit => hit.id === ordinary.id).serverMatched, true);
    const metadata = await handlers['conversation-search-history']({ sender });
    assert.deepEqual(metadata.items.map(row => row.id).sort(), [task.id, ordinary.id]);
  }
  fs.writeFileSync(ordinary.path, [
    { type: 'session', id: ordinary.id },
    { type: 'custom', customType: 'soduwork.task.binding', data: { taskId: 'other', taskTitle: 'Local task' } },
    { type: 'message', message: { role: 'user', content: 'updated local content' } },
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n');
  assert.deepEqual((await handlers['conversation-search']({ sender }, 'two-account fixture')).chats.map(hit => hit.id), [task.id],
    'search must not reuse a stale shared excerpt after the archive changed');
  assert.deepEqual((await handlers['conversation-search']({ sender }, 'updated local content')).chats.map(hit => hit.id), [ordinary.id]);
});

test('archive path canonicalization preserves same-root reads and refuses junctions and outside files', async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'soduwork-search-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = path.join(root, 'pi-agent'), directory = path.join(base, 'sessions');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'fixture.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'message', message: { role: 'user', content: 'trusted archive' } }) + '\n');
  let selected = fs.realpathSync.native(file);
  const app = { getPath: () => root }, access = { actor: () => ({ owner: 'fixture' }), assertCurrent() {}, assertOwner() {} };
  const session = { archivedConversation: async () => ({ id: 'fixture', adapterId: 'pi' }),
    historyEntry: async () => ({ ok: true, entry: { path: selected } }) };
  const read = require('../main/app-readonly-history.cjs').create({ app, session, access });
  assert.equal((await read('conversations.messages', { id: 'fixture' })).items[0].text, 'trusted archive');
  const linked = path.join(base, 'linked');
  fs.symlinkSync(directory, linked, process.platform === 'win32' ? 'junction' : 'dir');
  selected = path.join(linked, 'fixture.jsonl');
  await assert.rejects(read('conversations.messages', { id: 'fixture' }), /链接|联接点/);
  selected = path.join(root, 'outside.jsonl');
  fs.copyFileSync(file, selected);
  await assert.rejects(read('conversations.messages', { id: 'fixture' }), /路径不受信任/);
});

test('an application-owned profile can use a parent alias without permitting archive-root links', async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'soduwork-search-profile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile'), alias = path.join(root, 'profile-alias');
  const base = path.join(profile, 'pi-agent'), directory = path.join(base, 'sessions');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'fixture.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'message', message: { role: 'user', content: 'trusted profile' } }) + '\n');
  fs.symlinkSync(profile, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const app = { getPath: () => alias }, access = { actor: () => ({ owner: 'fixture' }), assertCurrent() {}, assertOwner() {} };
  let selected = path.join(alias, 'pi-agent', 'sessions', 'fixture.jsonl');
  const session = { archivedConversation: async () => ({ id: 'fixture', adapterId: 'pi' }),
    historyEntry: async () => ({ ok: true, entry: { path: selected } }) };
  const read = require('../main/app-readonly-history.cjs').create({ app, session, access });
  assert.equal((await read('conversations.messages', { id: 'fixture' })).items[0].text, 'trusted profile');
  selected = fs.realpathSync.native(file);
  assert.equal((await read('conversations.messages', { id: 'fixture' })).items[0].text, 'trusted profile');
  fs.renameSync(base, path.join(profile, 'moved'));
  fs.symlinkSync(path.join(profile, 'moved'), base, process.platform === 'win32' ? 'junction' : 'dir');
  selected = path.join(base, 'sessions', 'fixture.jsonl');
  await assert.rejects(read('conversations.messages', { id: 'fixture' }), /链接|联接点/);
});

function sourceFixture(overrides = {}) {
  const routes = [], window = { SoduWorkSearchCore: core, SoduWorkI18n: { translateText: text => text },
    SoduWorkAPI: { taskStorageKey: () => 'account-a', ...overrides },
    WorkspaceHost: { open: (...args) => routes.push(args) },
    WorkspaceShell: { projectForChat: () => null, searchProjects: () => [] },
    ShortcutBindings: require('../core/shortcut-bindings'),
    soduWorkAPI: {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../components/workspace/global-search-sources.js'), 'utf8'), { window });
  return { window, api: window.SoduWorkSearchSources, routes };
}
test('catalog results separate installed apps, plugins, disabled entries and denied entries', async () => {
  const app = { pluginId: 'app', name: 'App', installed: true, ui: { contributions: [{ slot: 'workspace.navigation' }] } };
  const f = sourceFixture({ pluginCatalog: async () => ({ remoteError: 'offline', items: [app, { ...app, pluginId: 'market', installed: false },
    { pluginId: 'plugin', name: 'Plugin' }, { pluginId: 'disabled', name: 'No', enabled: false }, { pluginId: 'denied', name: 'No', permissions: { canUse: false } }] }) });
  const result = await f.api.createSources().find(source => source.id === 'catalog').load('');
  assert.deepEqual(Array.from(result.rows, row => [row.type, row.id]), [['apps', 'app'], ['plugins', 'plugin']]);
  assert.equal(result.partial, true);
});
test('library searches span folders, find note text and never parse binary documents', async () => {
  const reads = [], filters = [], f = sourceFixture({ listLibrary: async filter => { filters.push(filter); return { items: [
    { id: 'nested', title: 'Notes', filename: 'notes.md', folderId: 'nested-folder', contentType: 'text/markdown', size: 30 },
    { id: 'binary', title: 'Report', filename: 'report.pdf', size: 30 },
    { id: 'removed', title: 'Deleted', deletedAt: '2026-01-01' },
  ] }; }, readLibraryContent: async id => { reads.push(id); return { content: 'release details' }; } });
  const result = await f.api.createSources().find(source => source.id === 'library-local').load('release');
  assert.equal(filters[0].scope, 'recommended'); assert.deepEqual(reads, ['nested']);
  assert.deepEqual(Array.from(core.rank(result.rows, 'release'), row => row.id), ['nested']);
});
test('typing reuses list and note reads; title results arrive before unread notes', async () => {
  const pending = deferred(), updates = []; let lists = 0, reads = 0;
  const f = sourceFixture({ listLibrary: async () => { lists++; return { items: [{ id: 'note', title: 'alpha title', filename: 'note.txt', contentType: 'text/plain', updatedAt: 1, size: 30 }] }; },
    readLibraryContent: () => { reads++; return pending.promise; } });
  const source = f.api.createSources().find(item => item.id === 'library-local');
  const searching = source.load('beta', () => true, result => updates.push(result));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(updates[0].rows[0].title, 'alpha title'); assert.equal(reads, 1);
  pending.resolve({ content: 'beta gamma body' }); await searching;
  assert.equal(core.rank(source.peek('alpha').rows, 'alpha')[0].id, 'note');
  assert.equal(core.rank((await source.load('gamma')).rows, 'gamma')[0].id, 'note');
  assert.equal(lists, 1); assert.equal(reads, 1);
  source.invalidate(); await source.load('alpha'); assert.equal(lists, 2);
});
test('local body hits publish while remote conversation inventory is still pending', async () => {
  const f = sourceFixture(), pending = deferred(), updates = [];
  f.window.WorkspaceShell.searchChats = () => [{ id: 'sidebar', title: 'needle sidebar' }];
  f.window.soduWorkAPI.conversationSession = { history: async () => ({ chats: [] }), searchHistory: () => pending.promise,
    search: async () => ({ ok: true, chats: [{ id: 'body', title: 'Other', text: 'needle body' }] }) };
  const source = f.api.createSources().find(item => item.id === 'chats');
  assert.equal(source.peek('needle').rows[0].id, 'sidebar');
  const searching = source.load('needle', () => true, result => updates.push(result));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(updates.some(result => result.rows.some(row => row.id === 'body')));
  pending.resolve({ ok: true, items: [{ id: 'remote', title: 'needle remote' }] });
  const result = await searching;
  assert.deepEqual(Array.from(result.rows, row => row.id).sort(), ['body', 'remote']);
});
test('remote metadata queries can find older matching files beyond the latest-500 window', async () => {
  const f = sourceFixture({ getLibraryStorageStatus: async () => ({ storage: { remote: { backend: 'nfs', configured: true, available: true } } }),
    listLibrary: async filters => ({ items: filters.query ? [{ id: 'older', title: 'release note', filename: 'note.pdf' }] : Array.from({ length: 500 }, (_, id) => ({ id: String(id), title: 'Other', filename: 'other.pdf' })) }) });
  const result = await f.api.createSources().find(source => source.id === 'library-remote').load('release');
  assert.equal(result.partial, true);
  assert.deepEqual(Array.from(core.rank(result.rows, 'release'), row => row.id), ['older']);
});
test('remote outage remains an error even when the status adapter has no cached configuration', async () => {
  const f = sourceFixture({ listLibrary: async () => ({ items: [] }), getLibraryStorageStatus: async () => ({ storage: { remote: { state: 'unavailable', configured: false, available: false } } }) });
  await assert.rejects(f.api.createSources().find(source => source.id === 'library-remote').load('release'), /UNAVAILABLE/);
});
test('search shortcuts whitelist navigation actions and respect configured bindings', async () => {
  const f = sourceFixture(); const executed = [];
  f.window.ShortcutSettings = { getRows: () => [{ id: 'open-library', title: 'Library', binding: 'Ctrl+Alt+L' }, { id: 'delete-everything', title: 'Delete' }], execute: id => executed.push(id) };
  const result = await f.api.createSources()[0].load('');
  assert.equal(result.rows.length, 1); assert.equal(result.rows[0].shortcut, 'Ctrl + Alt + L');
  await f.api.open({ type: 'actions', id: 'delete-everything' }); assert.deepEqual(executed, []);
  await f.api.open(result.rows[0]); assert.deepEqual(executed, ['open-library']);
});
test('automation results open the existing editor route without running a job', async () => {
  const f = sourceFixture(); await f.api.open({ type: 'schedules', id: 'daily' });
  assert.deepEqual(JSON.parse(JSON.stringify(f.routes)), [['schedules', { scheduleId: 'daily' }]]);
});
test('search copy registers complete English, Japanese and Korean packs after a frozen catalog', () => {
  const context = vm.createContext({ SoduWorkLocaleMessages: Object.freeze({ 'en-US': Object.freeze({ Existing: 'Existing' }) }) });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../core/locales/global-search.js'), 'utf8'), context);
  const packs = context.SoduWorkLocaleMessages;
  for (const locale of ['en-US', 'ja-JP', 'ko-KR']) {
    assert.ok(packs[locale]['全局搜索']); assert.ok(packs[locale]['关闭搜索']);
    assert.deepEqual(Object.keys(packs[locale]).filter(key => key !== 'Existing').sort(), Object.keys(packs['en-US']).filter(key => key !== 'Existing').sort());
    assert.equal(Object.values(packs[locale]).every(value => typeof value === 'string' && value.trim()), true);
  }
  assert.equal(packs['en-US'].Existing, 'Existing');
});

test('desktop search pages local task text and titles without account checks and keeps imports scoped', async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'soduwork-search-text-'));
  const app = { getPath: () => root };
  const store = require('../main/conversation/replica-store.cjs').create(path.join(root, 'history.sqlite'));
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const [task] = store.register([
    { id: 'task', historyProtection: 'account', taskId: 'private', creator: { account: 'other' }, title: 'Research', adapterId: 'runner' },
    { id: 'form', workOnly: true, workOwner: 'other', title: 'Research form' },
    { id: 'app', workOnly: true, title: 'Research app' },
    { id: 'retired', title: 'Research retired' },
    { id: 'copy', cached: true, title: 'Research imported', source: { id: 'foreign' } },
  ]);
  store.lifecycle('retired', 'delete');
  const messages = Array.from({ length: 240 }, (_, i) => ({ role: 'user', text: 'message ' + i }));
  messages[0] = { role: 'user', text: 'x'.repeat(140000) + ' needle ' + 'y'.repeat(140000), token: 'private-token' };
  store.saveDeviceHistory(task.id, { coverage: { complete: true }, snapshot: { messages, tools: [] } }, { expectedRevision: 0 });
  const bridge = require('../main/agent-runtime/pi-session-bridge');
  const access = require('../main/conversation/history-access');
  const origins = require('../main/conversation/app-origin.cjs');
  let signedIn = false;
  const checked = [];
  t.mock.method(origins, 'hasBindings', () => true);
  t.mock.method(origins, 'exists', (_app, id) => id === 'app');
  t.mock.method(access, 'actor', () => ({ readScope: signedIn ? 'current' : '', identity: {} }));
  t.mock.method(access, 'assertLocalCurrent', () => {});
  t.mock.method(access, 'visibleOnDevice', (_app, rows) => rows);
  t.mock.method(access, 'assertDeviceReadable', (_app, id) => {
    checked.push(id);
    if (id !== 'copy') throw Error('not readable');
  });
  t.mock.method(require('../main/app-menu-info.cjs'), 'createTrustedWindow', () => () => true);
  t.mock.method(bridge, 'desktopHistoryStore', () => store);
  const remote = t.mock.method(bridge, 'history', async () => ({ ok: true, chats: [{ id: 'remote', cloud: true, title: 'Research remote' }] }));
  const handlers = {}, event = { sender: { id: 300, once() {} } };
  nativeSearch.install({ app, ipcMain: { handle: (name, fn) => { handlers[name] = fn; }, on() {} } });
  const result = await handlers['conversation-search'](event, 'Research needle');
  assert.deepEqual(result.chats.map(row => row.id), ['task']);
  assert.equal(result.chats[0].messageIndex, 0);
  assert.equal(result.chats[0].pageRevision, store.localHistoryWindow('task').pageRevision);
  assert.equal(result.chats[0].deviceHistory, true);
  assert.match(result.chats[0].text, /needle/);
  assert.doesNotMatch(JSON.stringify(result), /private-token|creator|taskId|workOwner/);
  const titles = await handlers['conversation-search-history'](event);
  assert.deepEqual(titles.items.map(row => row.id).sort(), ['app', 'form', 'task']);
  assert.equal(titles.items.find(row => row.id === 'app').deviceHistory, false);
  assert.equal(titles.items.find(row => row.id === 'form').deviceHistory, true);
  assert.equal(remote.mock.callCount(), 0);
  assert.deepEqual(checked, []);
  signedIn = true;
  const all = await handlers['conversation-search-history'](event);
  assert.deepEqual(all.items.map(row => row.id).sort(), ['app', 'copy', 'form', 'task']);
  assert.deepEqual(checked.sort(), ['copy', 'remote']);
  assert.equal(remote.mock.calls[0].arguments[1].source, 'account');
  const matches = await handlers['conversation-search'](event, 'Research');
  assert.deepEqual(matches.chats.map(row => row.id).sort(), ['app', 'copy', 'form', 'task']);
  assert.ok(!matches.chats.find(row => row.id === 'copy').deviceHistory);
  assert.ok(!checked.includes('task'));
  store.lifecycle(task.id, 'delete');
  assert.ok(!(await handlers['conversation-search'](event, 'Research')).chats.some(row => row.id === task.id));
});

function desktopFixture(t, rows) {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'sw-search-refine-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = { getPath: () => root }, handlers = {}, event = { sender: { id: 9, once() {} } };
  const calls = [], copies = [];
  const catalog = { workspace: 'fixture', revision: 1 };
  const store = {
    localHistoryPage: async () => ({ ok: true, chats: rows, localCatalog: catalog, accountRows: copies }),
    catalogVersion: async () => catalog,
    localHistoryWindow(id, options) {
      calls.push({ id, ...options });
      const row = rows.find(item => item.id === id);
      const pageRevision = row.version || 'v1';
      if (options.ifRevision === pageRevision) return { row, pageRevision, unchanged: true };
      const start = (options.before ?? row.pages.length) - 1;
      return { row, pageRevision, start, source: 'transcript', items: [{ text: row.pages[start] }], partial: row.partial };
    },
  };
  const access = require('../main/conversation/history-access');
  let actor = { owner: 'local', readScope: 'local' }, allowed = true;
  t.mock.method(access, 'actor', () => actor);
  t.mock.method(access, 'assertLocalCurrent', (_app, captured) => assert.equal(captured, actor));
  t.mock.method(access, 'visibleOnDevice', (_app, input) => input);
  t.mock.method(access, 'assertDeviceReadable', () => { if (!allowed) throw Error('revoked'); });
  t.mock.method(require('../main/agent-runtime/pi-session-bridge'), 'desktopHistoryStore', () => store);
  t.mock.method(require('../main/app-menu-info.cjs'), 'createTrustedWindow', () => () => true);
  const handle = (name, fn) => { handlers[name] = fn; };
  nativeSearch.install({ app, ipcMain: { handle, on: handle } });
  return { calls, copies, store, changeOwner: () => { actor = { owner: 'new', readScope: 'new' }; },
    revoke: () => { allowed = false; }, cancel: () => handlers['conversation-search-cancel'](event, true),
    search: query => handlers['conversation-search'](event, query) };
}

test('narrowed searches validate the revision and skip only complete misses for all required body terms', async t => {
  const row = { id: 'first', title: 'Release', pages: ['中文文档', '最新消息'] };
  const f = desktopFixture(t, [row, { id: 'second', title: 'Release', pages: ['中文文档草案'] }]);
  await f.search('LEASE 中文 草案');
  assert.equal(f.calls.length, 3);
  f.calls.length = 0;
  const refined = await f.search('草案 ReLeAsE 中文文档');
  assert.deepEqual(refined.chats.map(row => row.id), ['second']);
  assert.deepEqual(f.calls.map(call => call.ifRevision), ['v1', undefined]);
  row.title = 'Release 草案';
  const renamed = await f.search('草案 中文文档');
  assert.deepEqual(renamed.chats.map(row => [row.id, row.messageIndex]), [['first', 0], ['second', 0]]);
  await f.search('缺失');
  row.pages[1] = '缺失内容'; row.version = 'v2';
  const changed = await f.search('缺失内容');
  assert.deepEqual(changed.chats.map(row => [row.id, row.messageIndex, row.pageRevision]), [['first', 1, 'v2']]);
  f.cancel(); f.calls.length = 0;
  await f.search('缺失内容');
  assert.ok(f.calls.every(call => !call.ifRevision));
});

test('incomplete scans, expired misses and account changes cannot suppress current search results', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = desktopFixture(t, [{ id: 'partial', pages: ['ok'], partial: true },
    { id: 'large', pages: Array(9).fill('more') }, { id: 'normal', pages: ['ok'] }]);
  f.copies.push({ id: 'external', cached: true, title: '消息详情', source: { id: 'origin' } });
  const first = await f.search('消息');
  assert.equal(first.partial, true);
  assert.deepEqual(first.chats.map(row => row.id), ['external']);
  f.revoke(); f.calls.length = 0;
  assert.deepEqual((await f.search('消息详')).chats, []);
  assert.deepEqual(f.calls.filter(call => call.ifRevision).map(call => call.id), ['normal']);
  now += 5001; f.calls.length = 0;
  await f.search('消息详情');
  assert.ok(f.calls.every(call => !call.ifRevision));
  f.changeOwner(); f.calls.length = 0;
  await f.search('消息详情');
  assert.ok(f.calls.every(call => !call.ifRevision));
});

test('a superseded desktop scan cannot overwrite a newer miss during catalog confirmation', async t => {
  const f = desktopFixture(t, [{ id: 'one', pages: ['message'] }]);
  const entered = deferred(), pending = deferred(), version = f.store.catalogVersion;
  f.store.catalogVersion = () => { entered.resolve(); return pending.promise; };
  const old = f.search('old');
  await entered.promise;
  f.store.catalogVersion = version;
  await f.search('new');
  pending.resolve(await version());
  await assert.rejects(old, /SEARCH_CANCELLED/);
  await f.search('newer');
  assert.equal(f.calls.at(-1).ifRevision, 'v1');
});

test('a native archive fallback and a truncated expansion are never treated as complete indexed misses', async t => {
  const f = desktopFixture(t, [{ id: 'archive', pages: [''] }, { id: 'truncated', pages: [''] }]);
  let text = 'initial';
  t.mock.method(require('../main/conversation/desktop-history-reader.cjs'), 'readDesktopArchive', async () => [{ text }]);
  const read = f.store.localHistoryWindow;
  f.store.localHistoryWindow = (id, options) => {
    const page = read(id, options);
    if (page.unchanged) return page;
    if (id === 'archive') return { ...page, source: 'missing' };
    return { ...page, items: [{ text, historyDisplayTruncated: !options.expand }] };
  };
  await f.search('new');
  text = 'new content';
  const result = await f.search('new content');
  assert.deepEqual(result.chats.map(row => row.id), ['archive', 'truncated']);
  assert.ok(f.calls.every(call => !call.ifRevision));
});

test('desktop search routes only explicit local hits to the passive viewer', async () => {
  const f = sourceFixture();
  const jumps = [];
  f.window.NativeChat = { revealSearchMatch: (query, current, hit) => jumps.push([query, hit.messageIndex, hit.pageRevision]) };
  f.window.soduWorkAPI.conversationSession = {
    history: async () => ({ chats: [] }),
    searchHistory: async () => ({ items: [{ id: 'form', title: 'Form', deviceHistory: true, adapterId: 'runner' },
      { id: 'app', title: 'App', deviceHistory: false }] }),
    search: async () => ({ chats: [{ id: 'body', title: 'Note', messageIndex: 0, text: 'needle', deviceHistory: true, pageRevision: 'current' }] }),
  };
  const result = await f.api.createSources().find(item => item.id === 'chats').load('needle');
  assert.equal(result.partial, false);
  for (const id of ['form', 'body', 'app']) await f.api.open(result.rows.find(row => row.id === id));
  assert.equal(f.routes[0][1].deviceHistory, true);
  assert.equal(f.routes[1][1].deviceHistory, true);
  assert.equal(f.routes[1][1].restoreReadingPosition, false);
  assert.equal(f.routes[2][1].deviceHistory, undefined);
  assert.deepEqual(jumps, [['needle', 0, 'current']]);
  f.window.WorkspaceHost.open = () => false;
  await f.api.open(result.rows.find(row => row.id === 'body'));
  assert.equal(jumps.length, 1, 'A failed navigation cannot reposition the previous page');
});

test('a desktop search shares directory reads, recovers legacy Pi text locally and fences cancellations', async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'soduwork-search-legacy-'));
  const app = { getPath: () => root }, file = path.join(root, 'history.sqlite');
  const store = require('../main/conversation/replica-store.cjs').create(file);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  store.register([{ id: 'legacy', title: 'Old chat' }, { id: 'runner', adapterId: 'opencode', title: 'Runner' }]);
  const directory = path.join(require('../main/pi-session/model-config').agentDir(app), 'sessions', 'fixture');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'legacy.jsonl'), [
    { type: 'session', id: 'legacy', timestamp: new Date().toISOString(), cwd: root },
    { type: 'message', id: 'one', message: { role: 'user', content: [{ type: 'text', text: 'needle' }], timestamp: Date.now() } },
  ].map(value => JSON.stringify(value)).join('\n') + '\n');
  const bridge = require('../main/agent-runtime/pi-session-bridge');
  const access = require('../main/conversation/history-access');
  t.mock.method(bridge, 'desktopHistoryStore', () => store);
  t.mock.method(access, 'actor', () => ({ readScope: '' }));
  t.mock.method(require('../main/app-menu-info.cjs'), 'createTrustedWindow', () => () => true);
  const runner = t.mock.method(require('../main/runner-runtime'), 'rpc', async () => { throw Error('unexpected runtime'); });
  const agent = t.mock.method(bridge, 'historyEntry', async () => { throw Error('unexpected agent'); });
  const pages = t.mock.method(store, 'localHistoryPage');
  const handlers = {}, event = { sender: { id: 328, once() {} } };
  const handle = (name, fn) => { handlers[name] = fn; };
  nativeSearch.install({ app, ipcMain: { handle, on: handle } });
  const [result] = await Promise.all([handlers['conversation-search'](event, 'needle'),
    handlers['conversation-search-history'](event)]);
  assert.equal(pages.mock.callCount(), 1);
  assert.deepEqual(result.chats.map(row => row.id), ['legacy']);
  assert.equal(result.partial, true);
  assert.equal(agent.mock.callCount(), 0);
  assert.equal(runner.mock.callCount(), 0);
  const cancelled = handlers['conversation-search'](event, 'needle');
  handlers['conversation-search-cancel'](event);
  await assert.rejects(cancelled, /SEARCH_CANCELLED/);
  const stale = handlers['conversation-search'](event, 'Old chat');
  store.lifecycle('legacy', 'delete');
  await assert.rejects(stale, /SEARCH_CANCELLED/);
});
