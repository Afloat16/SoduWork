/* Only explicit picks in a passive history need a draft. Live choices already
   belong to the native session. Never turn a cached badge into a send option. */
(function (global) {
  'use strict';
  const text = value => typeof value === 'string' && value.length <= 512 && !/[\u0000-\u001f]/.test(value) ? value : '';
  const provider = selection => selection?.providerId || selection?.model?.providerId || '';
  function selectionOf(row) {
    const name = text(row?.name);
    if (!name) return;
    const label = text(row.model?.label) || name;
    return { name, providerId: text(provider(row)), model: { id: name, label,
      ...(row.model?.missing === true ? { unavailable: true, missing: true } : {}) } };
  }
  function draftOf(row) {
    if (!text(row?.adapterId)) return;
    const selection = selectionOf(row.selection);
    const accessMode = ['readonly', 'standard'].includes(row.accessMode) ? row.accessMode : '';
    const effort = text(row.effort);
    const removed = row.removed?.model?.missing === true ? selectionOf(row.removed) : undefined;
    return selection || accessMode || effort || removed ? { adapterId: row.adapterId, selection, accessMode, effort, removed } : undefined;
  }
  function persistentSelection(selection) {
    if (!selection) return;
    const reference = global.SoduWorkModelChoice?.imageChoice?.(selection.name)?.name || selection.name;
    if (!reference.startsWith('local:')) return selection;
    // Private labels may contain a provider's wire model name. Persist only
    // opaque references, never legacy local IDs or catalog details.
    if (!/^local:model-[a-f0-9]{32}$/.test(reference) || selection.name !== reference) return;
    return { name: reference, model: { label: '本地模型', missing: selection.model.missing } };
  }
  function create(ctx) {
    let page;
    const memory = new Map();
    const owner = () => ctx._draftOwnerScope?.() || '';
    const current = () => page && page.id === ctx._sessionId && page.owner === owner() && page.epoch === ctx._draftScopeEpoch;
    function open(id, badge) {
      const scope = owner();
      page = null;
      if (!scope || scope.endsWith('@unbound') || !id) return;
      const key = 'soduwork.history-pick.v1:' + JSON.stringify([scope, id]);
      let draft = memory.get(key);
      if (!memory.has(key)) {
        try { draft = draftOf(JSON.parse(global.localStorage.getItem(key))); } catch { /* Storage may be disabled. */ }
      }
      page = { id, owner: scope, epoch: ctx._draftScopeEpoch, key, badge, draft };
    }
    function write(value) {
      const { key } = page;
      page.draft = value;
      const selection = persistentSelection(value?.selection), removed = persistentSelection(value?.removed);
      try {
        if (value) global.localStorage.setItem(key, JSON.stringify({ ...value, selection, removed }));
        else global.localStorage.removeItem(key);
        if (selection !== value?.selection || removed !== value?.removed) memory.set(key, value);
        else memory.delete(key);
      } catch {
        // Also remember clears so an older persisted draft cannot reappear.
        memory.set(key, value);
      }
    }
    function passive() {
      const snap = ctx._snap, execution = snap?.execution;
      return ctx._ref && snap?.localReplica && execution?.canContinueOnDevice && !execution.requirementPreview &&
        !execution.ownerHistoryPreview && !snap.workOnly && !snap.cloudHandoff && !ctx._sessionOptions.deviceRuntimeSelected;
    }
    function pick(change) {
      if (!current() || !passive()) return;
      const adapterId = ctx._sessionOptions.adapterId;
      const previous = page.draft?.adapterId === adapterId ? page.draft : null;
      write(draftOf({ ...previous, ...change, adapterId }));
    }
    function removed(selection) {
      if (!current() || !ctx._ref || ctx._snap?.workOnly || ctx._snap?.cloudHandoff) return;
      const adapterId = ctx._sessionOptions.adapterId;
      const previous = page.draft?.adapterId === adapterId ? page.draft : null;
      write(draftOf({ ...previous, adapterId, removed: selection }));
    }
    function clear() {
      if (!current()) return;
      if (page.draft) write(undefined);
      page.badge = null;
    }
    function observe(snapshot) {
      if (!current() || !snapshot?.devicePage || !snapshot.execution?.canContinueOnDevice) return;
      const model = snapshot.modelSelection, label = model?.model?.label;
      if (label && label !== model.name && label !== '本地模型' && !model.model.unavailable &&
          (page.badge?.adapterId !== snapshot.adapterId || page.badge?.modelSelection?.name !== model.name ||
            provider(page.badge.modelSelection) !== provider(model) || page.badge.modelSelection.model?.label === model.name)) {
        page.badge = { adapterId: snapshot.adapterId, modelSelection: model,
          previewAccessMode: page.badge?.adapterId === snapshot.adapterId ? page.badge.previewAccessMode : undefined };
      }
    }
    // A passive handle continues to publish the archived model until the
    // first send. Its follow-up snapshots must preserve an unsent manual pick.
    function merge(snapshot) {
      if (!current() || !passive() || !ctx._sessionOptions.deviceModelSelected ||
          !snapshot?.localReplica || !snapshot.execution?.canContinueOnDevice ||
          snapshot.execution.requirementPreview || snapshot.execution.ownerHistoryPreview ||
          snapshot.adapterId !== ctx._sessionOptions.adapterId) return snapshot;
      const modelSelection = ctx._snap.modelSelection;
      return modelSelection?.name === ctx._sessionOptions.modelName &&
        provider(modelSelection) === (ctx._sessionOptions.modelProviderId || '') ? { ...snapshot, modelSelection } : snapshot;
    }
    function restore() {
      if (!current() || !page.draft || !passive()) return;
      const options = ctx._sessionOptions;
      const { adapterId, selection, accessMode, effort } = page.draft;
      if (options.adapterId !== adapterId) return;
      if (selection) {
        ctx._snap = { ...ctx._snap, modelSelection: selection };
        Object.assign(options, { modelName: selection.name, modelProviderId: selection.providerId,
          modelLabel: selection.model.label, deviceModelSelected: true });
        delete options.reasoningEffort;
        delete options.thinkingLevel;
      }
      if (effort) {
        const native = adapterId === 'codex' || global.SoduWorkModelChoice?.parseVendorModelRef?.(options.modelName);
        options[native ? 'reasoningEffort' : 'thinkingLevel'] = effort;
      }
      // A stored request cannot override a later restriction or confer full access.
      const mode = ctx._snap.execution.continuationAccess?.mode || ctx._snap.previewAccessMode;
      if (accessMode === 'readonly' || accessMode === 'standard' && mode !== 'readonly') options.accessMode = accessMode;
    }
    // The first frame, the text page and the authorized preview may have
    // different references. Reuse only this target's matching display text.
    function display(state) {
      if (!current() || state.cloudHandoff || state.readOnlyHistory || ctx._snap?.workOnly ||
          ctx._sessionOptions.deviceRuntimeSelected || ctx._snap?.openBlocked) return;
      const { badge, draft } = page;
      const opening = state.restoringHistory;
      const adapter = opening ? badge?.adapterId || draft?.adapterId || state.adapterId : state.adapterId;
      if (opening && adapter) state.adapterId = adapter;
      const previous = badge?.adapterId === adapter ? badge : null;
      const choice = draft?.adapterId === adapter && (opening || passive()) ? draft : null;
      const pending = opening || state.accessPending && (state.devicePreview || state.devicePage);
      if (pending && !state.accessPolicy && !state.previewAccessMode)
        state.displayAccessMode = choice?.accessMode || previous?.previewAccessMode;
      state.historyModelPending = !!pending && !state.deviceModelSelected;
      // The cached transcript can still have a missing model from before
      // a manual replacement. Prefer this conversation's unsent selection.
      if (opening && choice?.selection) state.selection = choice.selection;
      const actual = state.selection;
      const saved = choice?.selection || previous?.modelSelection;
      const removed = draft?.adapterId === adapter && draft.removed;
      const identity = actual?.name && !opening ? actual : saved;
      if (removed && identity?.name === removed.name && provider(identity) === provider(removed)) {
        state.selection = removed;
        return;
      }
      const name = actual?.name;
      if (state.devicePreview && !state.devicePage && state.archivedModelName && !state.deviceModelSelected &&
          name && adapter !== 'codex' && !actual.model?.localOnly && !name.startsWith('local:') &&
          !name.startsWith('image::') && !name.startsWith('vendor::') && (!actual.model?.label || actual.model.label === name))
        state.deferHistoryModelName = true;
      if (!saved?.name || actual?.model?.unavailable || state.runtimeSwitching ||
          !(pending || state.devicePreview || state.devicePage)) return;
      if (actual?.name && !opening && (actual.name !== saved.name || provider(actual) !== provider(saved))) return;
      if (!actual?.name && !pending) return;
      const label = saved.model?.label;
      if (label && (pending || !actual?.model?.label || actual.model.label === actual.name || actual.model.label === '本地模型'))
        state.historyModelLabel = saved.model?.missing ? (global.SoduWorkI18n?.translateText?.('模型不存在') || '模型不存在') : label;
    }
    return { open, pick, removed, clear, observe, merge, restore, display, reset: () => { page = null; memory.clear(); } };
  }
  global.ChatSessionChoices = { create };
})(window);
