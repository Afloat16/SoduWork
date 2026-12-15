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
