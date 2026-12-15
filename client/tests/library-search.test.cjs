'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../components/workspace/global-search-core');
const fs = require('node:fs');
const vm = require('node:vm');
function source(items, readLibraryContent, remote = false) {
  const window = { SoduWorkSearchCore: core, SoduWorkAPI: {
    listLibrary: async () => ({ items }), readLibraryContent,
    getLibraryStorageStatus: async () => ({ remote: { available: true, backend: 'nfs' } }),
  } };
  const file = require.resolve('../components/workspace/global-search-sources');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { window });
  return window.SoduWorkSearchSources.createSources().find(s => s.id === (remote ? 'library-remote' : 'library-local'));
}
const note = { id: 'n', title: 'Note', filename: 'note.txt' };

test('show cached remote library rows for flat storage status', async () => {
  const remote = source([note], async () => ({}), true);
  await remote.load('');
  assert.equal(remote.peek('').rows[0].id, 'n');
});

test('stop superseded library requests after asynchronous reads', async () => {
  let current = true, updates = 0;
  const local = source([note], async () => { current = false; return { content: 'hit' }; });
  await local.load('hit', () => current, () => updates++);
  assert.equal(updates, 1);
});

test('count eligible text previews against the library read budget', async () => {
  const files = Array.from({ length: 200 }, (_, i) => ({ id: String(i), filename: 'a.pdf' }));
  const local = source([...files, note], async () => ({ content: 'target' }));
  const result = await local.load('target');
  assert.equal(core.rank(result.rows, 'target')[0].id, 'n');
  assert.equal(result.partial, false);
});

test('retain partial status when a cached truncated preview matches', async () => {
  const local = source([note], async () => ({ content: 'hit', preview: { truncated: true } }));
  assert.equal((await local.load('hit')).partial, true);
  assert.equal((await local.load('hit')).partial, true);
});

test('apply the same preview window to cold and cached matches', async () => {
  const local = source([note], async () => ({ content: 'a'.repeat(512 * 1024) + 'target' }));
  for (let i = 0; i < 2; i++) {
    const result = await local.load('target');
    assert.equal(result.partial, true);
    assert.equal(core.rank(result.rows, 'target').length, 0);
  }
});
