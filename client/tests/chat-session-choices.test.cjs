'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.resolve(__dirname, '../components/panels/chat-session-choices.js'), 'utf8');

const model = (name, providerId = 'alpha') => ({ name, providerId, model: { id: name, label: name.toUpperCase() } });
const preview = () => ({ localReplica: true, adapterId: 'pi', devicePage: true, modelSelection: model('original'),
  execution: { readOnly: true, canContinueOnDevice: true } });
function fixture() {
  const storage = new Map();
  const window = { localStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key) }, SoduWorkModelChoice: require('../core/model-choice') };
  vm.runInNewContext(source, { window });
  const ctx = { _draftOwnerScope: () => ctx.user, user: 'one', _draftScopeEpoch: 1, _ref: 'passive' };
  const choices = window.ChatSessionChoices.create(ctx);
  function open(id = 'a', badge) {
    Object.assign(ctx, { _sessionId: id, _snap: preview(), _sessionOptions: { adapterId: 'pi' } });
    choices.open(id, badge);
  }
  open();
  return { choices, ctx, open, storage, window };
}

test('cached labels paint the target only and can never grant a policy or choose a provider', () => {
  const { choices, ctx, open } = fixture();
  open('a', { adapterId: 'pi', modelSelection: model('saved'), previewAccessMode: 'full' });
  const first = { restoringHistory: true };
  choices.display(first);
  assert.equal(first.historyModelLabel, 'SAVED');
  assert.equal(first.displayAccessMode, 'full');
  assert.equal(first.accessPolicy, undefined);
  choices.restore();
  assert.deepEqual(ctx._sessionOptions, { adapterId: 'pi' });
  const next = { adapterId: 'pi', devicePage: true, selection: model('saved', 'second'), accessPending: true };
  choices.display(next);
  assert.equal(next.historyModelLabel, undefined);
  for (const overrides of [{ readOnlyHistory: true }, { cloudHandoff: {} }, { adapterId: 'codex' }]) {
    const state = { adapterId: 'pi', devicePage: true, accessPending: true, ...overrides };
    choices.display(state);
    assert.equal(state.displayAccessMode, undefined);
    assert.equal(state.historyModelLabel, undefined);
  }
  ctx._draftScopeEpoch++;
  const expired = { restoringHistory: true };
  choices.display(expired);
  assert.equal(expired.displayAccessMode, undefined);
});

test('manual choices survive a late snapshot and stay scoped to the owner, chat and runtime', () => {
  const { choices, ctx, open, storage } = fixture();
  choices.pick({ selection: model('saved'), accessMode: 'readonly', effort: 'high' });
  choices.reset();
  open('b');
  choices.restore();
  assert.equal(ctx._sessionOptions.modelName, undefined);
  ctx.user = 'two';
  open();
  choices.restore();
  assert.equal(ctx._sessionOptions.accessMode, undefined);
  ctx.user = 'one';
  open();
  ctx._sessionOptions.adapterId = 'codex';
  choices.restore();
  assert.equal(ctx._sessionOptions.modelName, undefined);
  open();
  choices.restore();
  assert.equal(ctx._sessionOptions.modelName, 'saved');
  assert.equal(ctx._sessionOptions.modelProviderId, 'alpha');
  assert.equal(ctx._sessionOptions.accessMode, 'readonly');
  assert.equal(ctx._sessionOptions.thinkingLevel, 'high');
  assert.equal(choices.merge(preview()).modelSelection.name, 'saved');
  const live = { ...preview(), localReplica: false };
  assert.equal(choices.merge(live), live);
  choices.clear();
  assert.equal(storage.size, 0);
});

test('passive choices cannot elevate access or override protected views', () => {
  const { choices, ctx, open, storage } = fixture();
  choices.pick({ accessMode: 'standard', selection: model('chosen') });
  open();
  ctx._snap.execution.continuationAccess = { adapterId: 'pi', mode: 'readonly' };
  choices.restore();
  assert.equal(ctx._sessionOptions.accessMode, undefined);
  const [key, value] = [...storage][0];
  storage.set(key, JSON.stringify({ ...JSON.parse(value), accessMode: 'full', accessConsentId: 'injected' }));
  open();
  choices.restore();
  assert.equal(ctx._sessionOptions.accessMode, undefined);
  assert.equal(ctx._sessionOptions.accessConsentId, undefined);
  for (const flag of ['ownerHistoryPreview', 'requirementPreview']) {
    open();
    ctx._snap.execution[flag] = true;
    choices.restore();
    assert.equal(ctx._sessionOptions.modelName, undefined);
  }
  ctx.user = 'ops@unbound';
  open();
  choices.pick({ accessMode: 'readonly' });
  assert.equal(storage.size, 1);
});

test('a missing model stays cleared until an explicit pick and never masks a different provider', () => {
  const { choices, ctx, open } = fixture();
  const saved = model('former');
  saved.model.missing = saved.model.unavailable = true;
  choices.removed(saved);
  open();
  const state = { adapterId: 'pi', devicePage: true, selection: model('former') };
  choices.display(state);
  assert.equal(state.selection.model.missing, true);
  state.selection = model('former', 'another');
  choices.display(state);
  assert.equal(state.selection.model.missing, undefined);
  choices.pick({ selection: model('replacement'), removed: null });
  open('a', { adapterId: 'pi', modelSelection: saved });
  const opening = { restoringHistory: true, selection: saved };
  choices.display(opening);
  assert.equal(opening.selection.name, 'replacement');
  assert.equal(opening.historyModelLabel, 'REPLACEMENT');
  choices.restore();
  assert.equal(ctx._snap.modelSelection.model.missing, undefined);
});

test('local draft storage excludes private labels and survives blocked writes within a window', () => {
  const { choices, ctx, open, storage, window } = fixture();
  const name = 'local:model-' + 'a'.repeat(32);
  choices.pick({ selection: { name, providerId: 'private', model: { label: 'private name' } } });
  assert.doesNotMatch([...storage.values()][0], /private/);
  open();
  choices.restore();
  assert.equal(ctx._snap.modelSelection.model.label, 'private name');
  window.localStorage.setItem = window.localStorage.removeItem = () => { throw Error('Unavailable'); };
  choices.pick({ selection: model('updated') });
  open();
  choices.restore();
  assert.equal(ctx._sessionOptions.modelName, 'updated');
  choices.clear();
  open();
  choices.restore();
  assert.equal(ctx._sessionOptions.modelName, undefined);
});
