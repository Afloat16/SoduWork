'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function element() {
  return {
    nodes: new Map(), attributes: new Map(), events: new Map(), dataset: {}, style: {},
    innerHTML: '', textContent: '', value: '', hidden: false, disabled: false,
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute(key, value) { this.attributes.set(key, String(value)); },
    getAttribute(key) { return this.attributes.get(key); },
    removeAttribute(key) { this.attributes.delete(key); },
    querySelector(selector) {
      if (!this.nodes.has(selector)) this.nodes.set(selector, element());
      return this.nodes.get(selector);
    },
    querySelectorAll() { return []; },
    addEventListener(type, callback, options) {
      const entries = this.events.get(type) || [];
      entries.push({ callback, signal: options?.signal }); this.events.set(type, entries);
    },
    before() {}, appendChild() {}, insertAdjacentHTML() {},
  };
}

function fixture(t, status = 'done', restored) {
  const root = element(), document = element(), window = element();
  document.createElement = element;
  document.getElementById = id => root.querySelector('#' + id);
  window.window = window; window.document = document; window.AbortController = AbortController;
  const task = { id: 'bound-task', status, requirementStage: 'reviewing',
    executionContext: { agent: { id: 'runner:device:pi' } }, workRouting: {
      conversationTurn: { conversationId: 'public-chat', executor: 'dispatch', state: 'completed' },
      reworkPending: { feedback: 'Revise the original deliverable' },
    } };
  const snapshot = restored || { adapterId: 'pi', displayName: 'Pi', status: 'idle',
    accessControl: {}, accessPolicy: { mode: 'readonly' },
    messages: [{ role: 'assistant', text: 'Original answer', sourceAgent: { agentId: 'pi' } }],
    execution: { taskExecutions: [{ taskId: task.id, executor: 'dispatch', status: 'completed',
      run: { engine: 'pi' } }], turnQueue: { activeTaskId: '' } } };
  const ctx = {
    _ref: 'same-ref', _sessionId: 'public-chat', _viewEpoch: 1,
    _sessionOptions: { adapterId: snapshot.adapterId, displayName: snapshot.displayName },
    _mode: 'readonly', _model: null, _snap: snapshot,
    _activeCollabTaskId: task.id, _collabTasks: new Map([[task.id, { task }]]),
    _runtimeBusy() { return this._snap.status === 'streaming'; },
    _render() { this._composerControls?.render(); },
    _paintBar() { this._composerControls?.render(); },
    _renderQueue() {}, _rememberConversationDraft() {},
  };
  let options;
  const sandbox = vm.createContext(window);
  for (const name of ['core/requirement-session-context.js', 'components/panels/agent-brand.js',
    'components/panels/work-composer.js', 'components/panels/chat-session-controls.js',
    'components/panels/chat-composer-bindings.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', name), 'utf8'), sandbox, { filename: name });
  }
  // Exercise production state projection, selection callbacks, and badge rendering.
  // Native picker click handling and parsed DOM are covered by the Electron suite.
  window.ChatComposerControls = { create(host, value) {
    options = value; return window.ChatSessionControls.create(host, value);
  } };
  window.ChatComposerBindings.create(ctx)._bind(root);
  t.after(() => ctx._composerControls.destroy());
  return { ctx, task, root, window, options,
    state: () => options.state(),
    select(id) {
      const displayName = window.AgentBrand.LABELS[id];
      options.runtimeSelected({ ok: true, adapterId: id, displayName,
        snapshot: { ...ctx._snap, adapterId: id, displayName } });
    },
    assertBadge(id) {
      assert.equal(root.querySelector('#nchatRuntimeName').textContent, window.AgentBrand.LABELS[id]);
      assert.equal(root.querySelector('#nchatRuntimeIcon').innerHTML,
        window.AgentBrand.html(id, { className: 'runtime-brand' }));
      if (window.AgentBrand.ICONS[id]) {
        assert.ok(root.querySelector('#nchatRuntimeIcon').innerHTML.includes('<img src="' + window.AgentBrand.ICONS[id] + '"'));
      } else {
        assert.ok(root.querySelector('#nchatRuntimeIcon').innerHTML.includes('class="agent-monogram"'));
        assert.ok(root.querySelector('#nchatRuntimeIcon').innerHTML.includes('>' + window.AgentBrand.MONOGRAMS[id] + '</span>'));
      }
    },
  };
}

test('a live policy or an actual approval channel determines the current chat permission label', t => {
  const f = fixture(t);
  const request = { schema: 'soduwork.access-policy/v1', approval: 'acp-request', supported: false, modes: [] };
  f.ctx._sessionOptions.accessControl = request;
  f.ctx._mode = 'readonly';
  for (const [control, policy, label] of [
    [undefined, null, '权限未确认'],
    [{ ...request, schema: 'future' }, null, '权限未确认'],
    [{ ...request, approval: 'unsupported' }, null, '底座管理'],
    [request, null, '按次确认'],
    [{ ...request, supported: true, approval: 'native-acp' }, null, '旧版权限'],
    [request, { mode: 'readonly' }, '只读'],
    [request, { mode: 'standard' }, '默认权限'],
    [request, { mode: 'full' }, '完全访问'],
  ]) {
    f.ctx._snap.accessPolicy = policy;
    f.ctx._snap.accessControl = control;
    f.ctx._paintBar();
    assert.equal(f.root.querySelector('#nchatModeName').textContent, label);
  }
});

test('a confirmed live permission updates the chat cache immediately and ignores stale acknowledgements', t => {
  const f = fixture(t), remembered = [];
  f.ctx._rememberConversationSnapshot = (id, snapshot) => remembered.push([id, snapshot.accessPolicy.mode]);
  f.options.accessChanged({ snapshot: { accessPolicy: { mode: 'full', revision: 3 } } });
  f.options.accessChanged({ snapshot: { accessPolicy: { mode: 'standard', revision: 2 } } });
  assert.deepEqual(remembered, [['public-chat', 'full']]);
  assert.equal(f.root.querySelector('#nchatModeName').textContent, '完全访问');
  assert.equal(f.ctx._snap.messages[0].text, 'Original answer');
});

test('unsent fork selections keep the visible thinking level after a model change', t => {
  const source = fs.readFileSync(path.join(__dirname, '../components/panels/panels-chat.js'), 'utf8');
  const method = source.slice(source.indexOf('    localForkSelection(id)'), source.indexOf('    readingPosition:'));
  for (const adapterId of ['pi', 'codebuddy', 'copilot', 'mcode', 'codex']) {
    const { ctx, options } = fixture(t, 'done', { adapterId, execution: { canContinueOnDevice: true },
      modelSelection: { name: 'old' }, thinking: { level: 'low' } });
    const preview = () => vm.runInNewContext('({' + method + '}).localForkSelection(_sessionId)', ctx);
    options.modelSelected({ name: 'new-model', providerId: 'new-provider' });
    assert.equal(preview().thinkingLevel, '', adapterId);
    options.thinkingChanged({ level: 'high' });
    assert.equal(preview().thinkingLevel, 'high', adapterId);
    assert.equal(preview().providerId, 'new-provider', adapterId);
  }
});

test('verified history shows the current conversation’s mode while discovery only gates editing', async t => {
  const f = fixture(t);
  const pending = [];
  f.ctx._api = () => ({ runtimes: () => new Promise(resolve => pending.push(resolve)) });
  const label = () => f.root.querySelector('#nchatModeName').textContent;
  const show = (adapterId, mode, savedAdapter = adapterId) => {
    const id = String(++f.ctx._viewEpoch);
    f.ctx._sessionId = id;
    f.ctx._ref = 'reader-' + id;
    f.ctx._sessionOptions = { adapterId };
    f.ctx._snap = { adapterId, localReplica: true, execution: { canContinueOnDevice: true,
      continuationAccess: { adapterId: savedAdapter, mode } } };
    f.ctx._paintBar();
    assert.equal(f.state().accessPolicy, null);
    assert.equal(f.state().accessControl, null);
  };
  show('pi', 'full');
  assert.equal(label(), '完全访问');
  assert.equal(f.root.querySelector('#nchatMode').dataset.permissionIcon, 'shieldAlert');
  show('opencode', 'readonly');
  assert.equal(label(), '只读');
  show('pi', 'full', 'opencode');
  assert.equal(label(), '', 'A pending read cannot display the previous choice or a transient error');
  assert.equal(f.root.querySelector('#nchatMode').getAttribute('aria-busy'), 'true');
  show('pi', 'standard');
  assert.equal(label(), '默认权限');
  const latest = pending.pop();
  for (const stale of pending) stale({ ok: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(label(), '默认权限');
  latest({ ok: true, availableRuntimes: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(label(), '默认权限');
  assert.equal(f.state().accessControl, null);
  assert.equal(f.ctx._sessionOptions.accessMode, undefined);
  assert.equal(f.root.querySelector('#nchatMode').getAttribute('aria-busy'), 'false');
});

test('slow device labels never flash a cached permission and settle even after a failed read', async t => {
  const f = fixture(t, 'done', { adapterId: 'pi', devicePage: true, localReplica: true,
    execution: { readOnly: true, canContinueOnDevice: true } });
  const label = () => f.root.querySelector('#nchatModeName').textContent;
  const slow = Promise.withResolvers();
  f.ctx._api = () => ({ snapshot: () => slow.promise });
  f.ctx._ref = '';
  f.ctx._snap = { adapterId: 'pi', previewAccessMode: 'readonly', accessPolicy: { mode: 'full' },
    nextAccessPolicy: { mode: 'standard' } };
  f.ctx._paintBar();
  assert.equal(label(), '');
  assert.equal(f.state().accessPolicy, undefined);
  assert.equal(f.state().nextAccessPolicy, undefined);
  f.ctx._ref = 'device';
  f.ctx._snap = { adapterId: 'pi', devicePage: true, localReplica: true,
    execution: { readOnly: true, canContinueOnDevice: true } };
  const reading = f.window.ChatComposerBindings.refreshDeviceLabels(f.ctx);
  f.ctx._paintBar();
  assert.equal(label(), '');
  assert.equal(f.state().accessPolicy, null);
  assert.equal(f.ctx._sessionOptions.accessMode, undefined);
  slow.resolve({ ok: true, labels: { previewAccessMode: 'standard' } });
  await reading;
  assert.equal(label(), '默认权限');
  f.ctx._ref = 'new-ref';
  delete f.ctx._snap.previewAccessMode;
  f.ctx._api = () => ({ snapshot: async () => { throw Error('unavailable'); } });
  const failed = f.window.ChatComposerBindings.refreshDeviceLabels(f.ctx);
  f.ctx._paintBar();
  assert.equal(label(), '');
  await failed;
  assert.equal(label(), '权限未确认');
});

test('device labels and details can settle in either order without displaying an intermediate permission', async t => {
  const f = fixture(t), bindings = f.window.ChatComposerBindings;
  const label = () => f.root.querySelector('#nchatModeName').textContent;
  const button = f.root.querySelector('#nchatMode');
  const start = ref => {
    f.ctx._ref = ref;
    f.ctx._snap = { adapterId: 'pi', devicePage: true, localReplica: true, previewAccessMode: 'full',
      execution: { readOnly: true, canContinueOnDevice: true } };
    bindings.beginDeviceAccess(f.ctx);
    f.ctx._paintBar();
    assert.equal(label(), '');
    assert.equal(button.getAttribute('aria-busy'), 'true');
    assert.equal(button.dataset.permissionIcon, 'shield');
  };
  f.ctx._api = () => ({ snapshot: async () => ({ ok: true, labels: { previewAccessMode: 'standard' } }) });
  start('first');
  await bindings.refreshDeviceLabels(f.ctx);
  assert.equal(label(), '', 'the authorized view is still pending');
  start('second');
  bindings.finishDeviceAccess(f.ctx, 'first');
  assert.equal(label(), '', 'a previous read must not end the current wait');
  const labels = bindings.refreshDeviceLabels(f.ctx);
  bindings.finishDeviceAccess(f.ctx, 'second');
  assert.equal(label(), '', 'a late label is still pending');
  await labels;
  assert.equal(label(), '默认权限');
  assert.equal(button.getAttribute('aria-busy'), 'false');
  assert.equal(f.state().accessPolicy, null);
  start('live');
  bindings.finishDeviceAccess(f.ctx, 'live');
  assert.equal(label(), '完全访问', 'a failed activation ends the wait on the original page');
  start('details');
  f.ctx._ref = 'verified';
  f.ctx._snap = { adapterId: 'pi', localReplica: true, execution: { readOnly: true, canContinueOnDevice: true,
    ownerHistoryPreview: true, continuationAccess: { adapterId: 'pi', mode: 'readonly' } } };
  f.ctx._paintBar();
  bindings.finishDeviceAccess(f.ctx, 'details');
  assert.equal(label(), '只读');
  assert.equal(button.getAttribute('aria-busy'), 'false');
  assert.equal(f.ctx._sessionOptions.accessMode, undefined);
});

test('an owner archive never turns a display label or a default into an execution policy', async t => {
  const f = fixture(t, 'done', { adapterId: 'pi', localReplica: true, previewAccessMode: 'full',
    execution: { canContinueOnDevice: true, ownerHistoryPreview: true, legacyAccess: true } });
  const label = () => f.root.querySelector('#nchatModeName').textContent;
  assert.equal(label(), '旧版权限');
  assert.equal(f.options.draft.active(), false);
  assert.equal(f.state().accessPolicy, undefined);
  assert.equal(f.state().accessControl, undefined);
  assert.equal(await f.options.draft.ready(), true);
  assert.equal(f.ctx._sessionOptions.accessMode, undefined);
  assert.equal(f.options.draft.selectModel('another', 'Another').ok, false);
  delete f.ctx._snap.execution.legacyAccess;
  f.ctx._snap.execution.continuationAccess = { adapterId: 'codex', mode: 'full' };
  f.ctx._paintBar();
  assert.equal(label(), '权限未确认');
  f.ctx._snap.execution.continuationAccess.adapterId = 'pi';
  f.ctx._paintBar();
  assert.equal(label(), '完全访问');
  assert.equal(f.state().accessPolicy, undefined);
  assert.equal(f.ctx._sessionOptions.accessMode, undefined);
});

test('owner details keep the pending picker labels without granting access or changing the archive', t => {
  const f = fixture(t, 'done', { adapterId: 'pi', localReplica: true, modelSelection: { name: 'saved' },
    execution: { canContinueOnDevice: true, ownerHistoryPreview: true, continuationAccess: { adapterId: 'pi', mode: 'full' } } });
  f.ctx._sessionOptions.ownerPendingChoice = {
    accessMode: 'readonly', deviceModelSelected: true, selection: { name: 'chosen' } };
  f.ctx._paintBar();
  assert.equal(f.root.querySelector('#nchatModeName').textContent, '只读');
  assert.equal(f.state().selection.name, 'chosen');
  assert.equal(f.state().accessPolicy, undefined);
  assert.equal(f.ctx._snap.modelSelection.name, 'saved');
  assert.equal(f.ctx._snap.execution.continuationAccess.mode, 'full');
  Object.assign(f.ctx._sessionOptions.ownerPendingChoice, { deviceRuntimeSelected: true, adapterId: 'codex' });
  assert.equal(f.state().adapterId, 'codex');
  f.ctx._snap.modelSelection.model = { missing: true };
  assert.equal(f.state().ownerModelRecovery, true);
  assert.equal(f.state().adapterId, 'pi');
  assert.equal(f.state().selection.name, 'saved');
});

test('owner history opens pickers only on its own verified native handle', async t => {
  for (const selector of ['#nchatMode', '#nchatRuntime', '#nchatModel .nmodel-button']) {
    const f = fixture(t, 'done', { adapterId: 'pi', localReplica: true,
      execution: { readOnly: true, canContinueOnDevice: true, ownerHistoryPreview: true } });
    const button = f.root.querySelector(selector), clicks = [];
    button.isConnected = true;
    button.click = () => clicks.push(f.ctx._ref);
    const activate = () => button.events.get('click')[0].callback({
      currentTarget: button, preventDefault() {}, stopImmediatePropagation() {},
    });
    f.ctx._ensure = async () => false;
    await activate();
    assert.deepEqual(clicks, []);
    const opening = Promise.withResolvers();
    f.ctx._ensure = async () => opening.promise;
    const stale = activate();
    f.ctx._viewEpoch++;
    opening.resolve(true);
    await stale;
    assert.deepEqual(clicks, []);
    f.ctx._ensure = async (id, ref) => {
      assert.equal(id, 'public-chat');
      assert.equal(ref, 'same-ref');
      f.ctx._ref = 'native';
      f.ctx._snap = { adapterId: 'pi', accessPolicy: { mode: 'standard' } };
      return true;
    };
    await activate();
    assert.deepEqual(clicks, ['native']);
  }
});

test('the permission picker verifies a text-only page or joins its existing preview before offering full access', async t => {
  for (const scenario of ['text-only', 'joining', 'account switch', 'refused']) {
    const f = fixture(t, 'done', { adapterId: 'pi', localReplica: true, devicePage: true, previewAccessMode: 'full',
      execution: { readOnly: true, canContinueOnDevice: true } });
    const button = f.root.querySelector('#nchatMode'), clicks = [];
    button.isConnected = true;
    button.click = () => clicks.push(f.ctx._ref);
    const verified = Promise.withResolvers();
    const policy = { schema: 'soduwork.access-policy/v1', supported: true, modes: ['standard', 'readonly', 'full'] };
    f.ctx._api = () => ({ runtimes: async () => ({ ok: true, runtimes: [{ id: 'pi', accessControl: policy }] }) });
    if (scenario === 'joining')
      f.ctx._openingTask = Object.assign(verified.promise, { previewRef: f.ctx._ref, previewOnly: true });
    f.ctx._ensure = async (...args) => {
      assert.notEqual(scenario, 'joining');
      assert.deepEqual(args.slice(0, 4), ['public-chat', 'same-ref', '', '']);
      assert.equal(args[4].previewOnly, true);
      return verified.promise;
    };
    const pending = button.events.get('click')[0].callback({ currentTarget: button, preventDefault() {}, stopImmediatePropagation() {} });
    assert.deepEqual(clicks, []);
    assert.equal(f.state().accessPolicy, null);
    if (scenario === 'account switch') f.ctx._draftScopeEpoch = 2;
    if (scenario !== 'refused') {
      f.ctx._ref = 'verified';
      f.ctx._snap = { adapterId: 'pi', localReplica: true, execution: { readOnly: true, canContinueOnDevice: true,
        continuationAccess: { adapterId: 'pi', mode: 'standard' } } };
    }
    verified.resolve(scenario !== 'refused');
    await pending;
    assert.deepEqual(clicks, scenario === 'account switch' ? [] : [f.ctx._ref]);
    if (scenario === 'account switch') continue;
    f.options.draft.prepareAccess();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.state().accessControl.modes.includes('full'), scenario !== 'refused');
    assert.equal(f.ctx._sessionOptions.accessMode, undefined);
  }
});

test('a verified legacy Pi archive never displays a new-chat mode or enables full access', async t => {
  const f = fixture(t);
  const control = { schema: 'soduwork.access-policy/v1', supported: true, modes: ['standard', 'readonly', 'full'] };
  f.ctx._api = () => ({ runtimes: async () => ({ ok: true, runtimes: [{ id: 'pi', accessControl: control }] }) });
  f.ctx._snap = { adapterId: 'pi', localReplica: true, execution: { readOnly: true, canContinueOnDevice: true, legacyAccess: true } };
  f.ctx._paintBar();
  const label = () => f.root.querySelector('#nchatModeName').textContent;
  assert.equal(label(), '旧版权限');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(label(), '旧版权限');
  assert.equal(f.state().accessPolicy, null);
  assert.equal(f.state().accessControl.modes.includes('full'), false);
});

test('a relocated workspace keeps plain text editable but cannot submit or receive files until verified', t => {
  const f = fixture(t), input = f.root.querySelector('#nchatInput');
  f.window.ChatStatus = { needsWorkspaceRelocation: () => true };
  f.ctx._send = () => assert.fail('a draft cannot run before relocation');
  input.value = 'unfinished';
  input.events.get('keydown')[0].callback({ key: 'Enter', preventDefault: () => assert.fail('allow a newline') });
  f.root.querySelector('#nchatSend').events.get('click')[0].callback();
  let prevented = 0;
  const paste = types => input.events.get('paste')[0].callback({ clipboardData: { types },
    preventDefault() { prevented++; }, stopImmediatePropagation() {} });
  paste(['text/plain']);
  assert.equal(prevented, 0);
  paste(['Files']);
  assert.equal(prevented, 1);
  assert.equal(input.value, 'unfinished');
});

test('a loaded device page does not project the account default as an archive permission', async t => {
  const f = fixture(t, 'done', { adapterId: 'pi', devicePage: true, localReplica: true,
    previewAccessMode: 'full', execution: { readOnly: true, canContinueOnDevice: true } });
  const policy = { schema: 'soduwork.access-policy/v1', approval: 'native-acp', supported: true,
    modes: ['standard', 'readonly', 'full'] };
  f.ctx._api = () => ({ runtimes: async () => ({ ok: true,
    availableRuntimes: [{ id: 'pi', accessControl: policy }] }) });
  f.ctx._sessionOptions = { adapterId: 'pi' };
  await f.options.draft.runtimes();
  assert.equal(f.state().accessPolicy, null);
  assert.equal(f.state().previewAccessMode, 'full');
  f.ctx._sessionOptions.accessMode = 'readonly';
  f.ctx._paintBar();
  assert.equal(f.state().accessPolicy.mode, 'readonly');
});

test('late device labels refresh the composer without granting access or overwriting a newer selection', async t => {
  const f = fixture(t, 'done', { adapterId: 'pi', devicePage: true, localReplica: true,
    execution: { readOnly: true, canContinueOnDevice: true } });
  const saved = { name: 'saved', providerId: 'archive', model: { id: 'saved', label: 'Saved' } };
  const chosen = { name: 'chosen', model: { id: 'chosen', label: 'Chosen' } };
  const refresh = () => f.window.ChatComposerBindings.refreshDeviceLabels(f.ctx);
  let resolve;
  f.ctx._api = () => ({ snapshot: (ref, options) => {
    assert.equal(ref, 'same-ref');
    assert.equal(options.readLabels, true);
    return new Promise(done => { resolve = () => done({ ok: true, labels: {
      modelSelection: saved, previewAccessMode: 'full', accessPolicy: { mode: 'full' } } }); });
  } });
  const paint = t.mock.method(f.ctx, '_paintBar');
  const old = refresh();
  f.ctx._viewEpoch++;
  resolve(); await old;
  assert.equal(paint.mock.callCount(), 0);
  const opening = Promise.withResolvers();
  f.ctx._openingTask = Object.assign(opening.promise, { previewRef: 'same-ref' });
  const current = refresh();
  resolve();
  await new Promise(done => setImmediate(done));
  assert.equal(paint.mock.callCount(), 0, 'a label must not change the selection during a pending archive read');
  opening.resolve(false);
  await current;
  f.ctx._openingTask = null;
  assert.equal(paint.mock.callCount(), 1);
  assert.equal(f.state().selection.name, 'saved');
  assert.equal(f.ctx._sessionOptions.archivedModelName, 'saved');
  assert.equal(f.root.querySelector('#nchatModeName').textContent, '完全访问');
  assert.equal(f.ctx._sessionOptions.accessMode, undefined);
  assert.equal(f.ctx._snap.accessPolicy, undefined);
  assert.equal(f.state().accessPolicy, null);
  const changed = refresh();
  f.options.modelSelected(chosen);
  f.ctx._sessionOptions.accessMode = 'readonly';
  resolve(); await changed;
  assert.equal(f.state().selection.name, 'chosen');
  assert.equal(f.state().previewAccessMode, 'readonly');
  assert.equal(f.state().accessPolicy, null);
  const switched = refresh();
  f.select('qwen');
  resolve(); await switched;
  assert.equal(f.ctx._snap.previewAccessMode, undefined);
});

test('a draft rechecks the chosen runtime on click, even when the open picker still lists it', async t => {
  const f = fixture(t);
  const runtime = { id: 'cursor', modelMode: 'account', availability: { ok: true } };
  const calls = [];
  let loggedIn = true;
  const api = {
    runtimes: async () => ({ ok: true, availableRuntimes: [runtime] }),
    probe: async id => { calls.push(id); return loggedIn ? { ok: true } : { ok: false, state: 'unauthed', reason: 'login required' }; },
  };
  const ctx = { _viewEpoch: 1, _sessionOptions: { adapterId: 'pi' }, _api: () => api };
  const draft = f.window.ChatComposerBindings.createDraftControls(ctx);
  t.after(() => draft.destroy());
  await draft.runtimes();
  loggedIn = false;
  const denied = await draft.selectRuntime('cursor');
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'login required');
  assert.equal(denied.unavailable.state, 'unauthed');
  assert.equal(ctx._sessionOptions.adapterId, 'pi');
  loggedIn = true;
  assert.equal((await draft.selectRuntime('cursor')).ok, true);
  const stale = draft.selectRuntime('cursor');
  ctx._viewEpoch++;
  assert.equal((await stale).ok, false);
  assert.deepEqual(calls, ['cursor', 'cursor', 'cursor']);
});

test('the active draft shows the permission contract from the selection probe', async t => {
  const f = fixture(t);
  const policy = { schema: 'soduwork.access-policy/v1', approval: 'native-acp', supported: true, modes: ['standard'] };
  const runtime = { id: 'fixture', availability: { ok: true } };
  const api = {
    runtimes: async () => ({ ok: true, availableRuntimes: [runtime] }),
    probe: async () => ({ ok: true, accessControl: policy }),
  };
  const ctx = { _viewEpoch: 1, _sessionOptions: { adapterId: 'pi' }, _api: () => api };
  const draft = f.window.ChatComposerBindings.createDraftControls(ctx);
  t.after(() => draft.destroy());
  await draft.runtimes();
  const selected = await draft.selectRuntime(runtime.id);
  assert.equal(selected.ok, true);
  ctx._sessionOptions.adapterId = selected.adapterId;
  assert.equal(draft.state().accessControl?.approval, policy.approval);
});

test('drafts cannot grant a permission from a catalog declaration after the runtime reply loses it', async t => {
  const f = fixture(t);
  const schema = 'soduwork.access-policy/v1';
  const request = { schema, approval: 'acp-request', supported: false, modes: [] };
  const policy = { schema, approval: 'native-acp', supported: true, modes: ['standard', 'readonly', 'full'] };
  const runtime = { id: 'fixture', accessControl: request, availability: { ok: true } };
  const ctx = { _viewEpoch: 1, _sessionOptions: { adapterId: runtime.id },
    _api: () => ({ runtimes: async () => ({ ok: true, availableRuntimes: [runtime] }) }) };
  const draft = f.window.ChatComposerBindings.createDraftControls(ctx);
  t.after(() => draft.destroy());
  await draft.runtimes();
  assert.equal(draft.state().accessControl, null);
  runtime.accessControl = policy;
  runtime.availability.accessControl = request;
  await draft.runtimes(true);
  assert.equal(draft.state().accessControl.approval, 'acp-request');
  assert.equal(draft.state().accessPolicy, null);
  ctx._sessionOptions.accessMode = 'readonly';
  assert.equal((await draft.selectRuntime(runtime.id)).ok, false);
  runtime.availability.accessControl = policy;
  await draft.runtimes(true);
  assert.equal(draft.state().accessPolicy.mode, 'readonly');
  assert.equal((await draft.selectRuntime(runtime.id)).ok, true);
});

for (const status of ['done', 'cancel']) {
  test(status + ': completed task receipts cannot override successful repeated runtime selections', t => {
    const f = fixture(t, status);
    const preserved = JSON.stringify({ task: f.task, messages: f.ctx._snap.messages,
      execution: f.ctx._snap.execution });
    f.root.querySelector('#nchatInput').value = 'Keep this unsent draft';
    for (const id of ['kimi', 'qwen', 'pi', 'kimi']) {
      f.select(id); f.assertBadge(id);
      assert.equal(f.state().adapterId, id);
      assert.equal(f.state().taskRuntime, '');
      assert.equal(f.ctx._sessionOptions.adapterId, id);
      assert.equal(f.root.querySelector('#nchatInput').value, 'Keep this unsent draft');
      assert.equal(f.ctx._ref, 'same-ref');
      assert.equal(JSON.stringify({ task: f.task, messages: f.ctx._snap.messages,
        execution: f.ctx._snap.execution }), preserved);
    }
    f.ctx._snap.status = 'streaming'; f.ctx._composerControls.render(); f.assertBadge('kimi');
    assert.equal(f.state().busy, true, 'ordinary streaming does not revive a finished task runtime');
    const reopened = fixture(t, status, JSON.parse(JSON.stringify(f.ctx._snap)));
    reopened.assertBadge('kimi');
    assert.equal(reopened.state().taskRuntime, '');
    assert.equal(reopened.ctx._snap.messages[0].sourceAgent.agentId, 'pi');
  });
}

test('unfinished controlled review and rework keep their original dispatch identity while idle or running', t => {
  const f = fixture(t, 'doing');
  f.ctx._snap.adapterId = 'kimi'; f.ctx._snap.displayName = 'Kimi Code';
  f.ctx._composerControls.render(); f.assertBadge('pi');
  assert.equal(f.state().taskRuntime, 'pi');
  f.ctx._snap.execution.taskExecutions[0].run.engine = 'qwen';
  for (const status of ['idle', 'streaming']) {
    f.ctx._snap.status = status; f.ctx._composerControls.render(); f.assertBadge('qwen');
    assert.equal(f.state().adapterId, 'kimi');
    assert.equal(f.state().taskRuntime, 'qwen');
  }
});

test('a local history Agent switch marks the draft and clears the old Agent permission badge', t => {
  const f = fixture(t, 'done', { adapterId: 'qwen', devicePage: true, localReplica: true, previewAccessMode: 'full',
    execution: { readOnly: true, canContinueOnDevice: true } });
  f.ctx._sessionOptions.deviceModelSelected = true;
  f.select('pi');
  assert.equal(f.ctx._sessionOptions.deviceRuntimeSelected, true);
  assert.equal(f.ctx._sessionOptions.deviceModelSelected, undefined);
  assert.equal(f.state().previewAccessMode, undefined);
});
