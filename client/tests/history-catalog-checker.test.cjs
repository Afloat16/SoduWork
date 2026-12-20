'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { catalogChecker, signedOutActor } = require('../main/conversation/history-access');

const app = { getPath: () => assert.fail('Catalog checks must use the captured snapshots') };
const owner = 'a'.repeat(32);
const local = { id: 'chat', localReplica: true, workOwner: owner, historyAliasIds: ['native'] };
const snapshot = (name, id, value) => ({ name, file: crypto.createHash('sha256').update(id).digest('hex') + '.json', value });

test('the catalog hashes each session at most once across metadata directories', t => {
  const entries = [
    snapshot('session-memory-bindings', 'chat', { owner, ids: [] }),
    snapshot('requirement-session-context', 'native', { owner, version: 1 }),
    snapshot('conversation-work-cards', 'native', { owner, hasRequirement: true }),
  ];
  const hash = t.mock.method(crypto, 'createHash');
  assert.equal(catalogChecker(app, signedOutActor, [])(local), 'device');
  assert.equal(hash.mock.callCount(), 0);
  assert.equal(catalogChecker(app, signedOutActor, entries)(local), 'device');
  assert.equal(hash.mock.callCount(), 2);
});

test('catalog snapshots keep alias restrictions independent across rows and refreshes', () => {
  const memory = snapshot('session-memory-bindings', 'native', { owner, ids: [] });
  const malformed = snapshot('conversation-tasks', 'native', [{ taskId: '' }]);
  const check = catalogChecker(app, signedOutActor, [memory, malformed]);
  assert.equal(check(local), false);
  assert.equal(check({ ...local, id: 'other', historyAliasIds: [] }), 'device');
  assert.equal(check(local), false);
  assert.equal(catalogChecker(app, signedOutActor, [memory])(local), 'device');
  const cloudCopy = snapshot('conversation-runtime-segments', 'copy', {
    id: 'copy', version: 1, owner, savedCopy: true, active: { sessionId: 'native' }, segments: [],
  });
  assert.equal(catalogChecker(app, signedOutActor, [memory, cloudCopy])(local), false);
});

test('the index only reuses device entries verified by the policy for the same metadata snapshot', async () => {
  const { create } = require('../main/conversation/history-catalog-index.cjs');
  const checked = [];
  let stamp = 'first';
  const store = {
    catalog(revision) {
      const base = { workspace: 'local', revision: 1, dataVersion: 1 };
      if (revision === 1) return base;
      return { ...base, items: ['shared', 'private'].map(id => ({
        id, historyAliasIds: [], ownership: {}, device: true,
      })) };
    },
  };
  const policy = {
    snapshot: () => ({ stamp, entries: [stamp] }),
    checker: (viewer, [version]) => item => {
      checked.push(item.id);
      if (item.id === 'shared' && version === 'first') return 'device';
      return viewer.readScope === 'one' && 'account';
    },
  };
  const index = create({ store, policy, incremental: true, guard() {} });
  const first = await index.catalog({ readScope: 'one' });
  assert.deepEqual(first.items.map(item => item.id), ['shared', 'private']);
  first.items[0].historyAliasIds.push('untrusted');
  index.invalidateViewer();
  const second = await index.catalog({ readScope: 'two' });
  assert.deepEqual(second.items.map(item => item.id), ['shared']);
  assert.deepEqual(second.items[0].historyAliasIds, []);
  assert.deepEqual(checked, ['shared', 'private', 'private']);
  stamp = 'changed';
  assert.deepEqual((await index.catalog({ readScope: 'two' })).items, []);
  assert.deepEqual(checked.slice(-2), ['shared', 'private']);
});
