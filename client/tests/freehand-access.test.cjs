'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const catalog = require('../main/agent-runtime/runtime-catalog');
const { createRunnerRuntimeAdapter } = require('../main/agent-runtime/runner-adapter');
const rules = require('../main/access-control/policy');
const automation = require('../main/access-control/automation-access');
const { applyPolicy } = require('../main/conversation/work-conversation-opening');
const { create } = require('../main/access-control/new-chat-consent');
const runtimeSpec = catalog.runtime('freehand');

function desktop(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'freehand-consent-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false, mainFrame: {},
    getURL: () => pathToFileURL(join(__dirname, '../desk.html')).href });
  const event = { sender, senderFrame: sender.mainFrame };
  return { cwd, app: { getPath: () => cwd }, platform: 'linux', event, work: { first: false },
    BrowserWindow: { fromWebContents: () => ({}) }, options: { adapterId: 'freehand', accessMode: 'full' } };
}

test('FreeHand only accepts its reviewed permission contract and rejects every automation entry', () => {
  assert.deepEqual(runtimeSpec.accessControl, { schema: rules.SCHEMA, supported: true, modes: ['full'],
    approval: 'native-acp', sandbox: false });
  for (const change of [{ modes: ['standard', 'readonly', 'full'] }, { approval: 'acp-request' },
    { sandbox: true }, { supported: false, modes: [] }]) {
    assert.throws(() => catalog.normalize({ ...runtimeSpec, accessControl: { ...runtimeSpec.accessControl, ...change } }),
      { code: 'INVALID_RUNTIME_CATALOG' });
  }
  const options = { adapterId: 'freehand' };
  for (const trigger of ['manual', 'schedule']) assert.throws(() =>
    automation.capture(null, options, {}, 'run', trigger), /不支持自动化/);
  assert.throws(() => automation.authorize(null, options, {}, 'run'), /不支持自动化/);
});

test('FreeHand needs explicit consent even with a saved full preference and never escalates a draft', async t => {
  const f = desktop(t);
  require('node:fs').writeFileSync(join(f.cwd, 'access-preferences.json'),
    JSON.stringify({ schema: 2, mode: 'full', revision: 2, fullConsentVersion: 1 }));
  let calls = 0;
  const confirmFullAccess = async () => { calls++; return false; };
  for (const patch of [{ platform: 'win32' }, { event: null }, { automationContext: {} },
    ...[{ taskRef: 't' }, { intent: 'goal' }, { accessMode: 'standard' }, { mode: 'readonly' }, { nativeRelay: true }]
      .map(change => ({ options: { ...f.options, ...change } }))]) {
    assert.equal((await applyPolicy({ ...f, ...patch, confirmFullAccess })).ok, false);
  }
  assert.equal(calls, 0);
  assert.equal((await applyPolicy({ ...f, confirmFullAccess })).cancelled, true);
  assert.equal(calls, 1);
  assert.equal(f.options.accessPolicy, undefined);
  const consent = create({ ...f, confirmFullAccess: async () => true });
  const token = await consent.confirm(f.event, { adapterId: 'freehand', draftId: 'fresh' });
  const opts = { ...f.options, accessDraftId: 'fresh', accessConsentId: token.consentId };
  const accessConsent = consent.reserve(f.event, opts);
  assert.equal((await applyPolicy({ ...f, accessConsent, confirmFullAccess })).ok, true);
  assert.equal(calls, 1, 'the verified draft does not need a duplicate prompt');
  assert.deepEqual(f.options.accessPolicy, rules.create('full', f.cwd));
  accessConsent.commit();
  assert.throws(() => consent.reserve(f.event, opts), /失效/);
  const pi = await consent.confirm(f.event, { adapterId: 'pi', draftId: 'other' });
  assert.throws(() => consent.reserve(f.event, { ...opts, accessDraftId: 'other', accessConsentId: pi.consentId }), /失效/);
});

test('FreeHand can restore history without authorizing a new turn', async t => {
  const { app, cwd } = desktop(t);
  const history = [
    { kind: 'user', text: 'Old question', seq: 1, round: 1, seg: 1, at: 1700000000, done: true },
    { kind: 'say', text: 'Old answer', seq: 2, round: 1, seg: 1, at: 1700000001, done: true },
  ];
  const calls = [];
  const runnerRuntime = { async rpc(op, input) {
    calls.push(op);
    if (op === 'runtime.detect') return require('./fixture/runner-access.cjs').runnerDetected('freehand');
    if (op === 'job.session') return { ok: true, data: { ref: input.ref, cli: 'freehand', workDir: cwd,
      state: 'done', status: 'done', taskId: 'chat-fixture', started: 1700000000, ended: 1700000001,
      ok: true, seq: history.length, items: history.filter(i => i.seq > (input.since || 0)).slice(0, input.limit || 100) } };
    if (op === 'runtime.sessions') return { ok: true, data: { runs: [] } };
    throw Error('unexpected ' + op);
  } };
  const adapter = createRunnerRuntimeAdapter({ app, runnerRuntime, runtimeSpec,
    modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'synthetic', key: 'fixture' } }) } });
  const session = await adapter.resumeSession({ identity: {}, native: { runner: { openOptions: {
    cwd, modelName: 'synthetic', resumePath: 'chat-fixture', resumedConversation: true } } } });
  t.after(() => session.dispose());
  for (let n = 0; n < 100 && (session.snapshot().messages.length !== 2 || session.snapshot().status !== 'idle'); n++)
    await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(session.snapshot().messages.map(x => x.text || x.blocks?.[0]?.text), ['Old question', 'Old answer']);
  assert.equal(session.snapshot().accessPolicy, null);
  const result = await session.send({ text: 'Follow up' }).completion;
  assert.equal(result.ok, false);
  assert.match(result.reason, /FreeHand/);
  assert.equal(calls.some(op => ['job.dispatch', 'job.comment'].includes(op)), false);
});

test('FreeHand rechecks the live local Runner before dispatch and refuses background and bound work', async t => {
  const { app, cwd } = desktop(t);
  const accessPolicy = rules.create('full', cwd);
  let capability = runtimeSpec.accessControl;
  const calls = [];
  const runnerRuntime = { async rpc(op) {
    calls.push(op);
    if (op === 'runtime.detect') return { ok: true, data: { installed: true, accessControl: capability } };
    throw Error('unexpected ' + op);
  } };
  const adapter = createRunnerRuntimeAdapter({ app, runnerRuntime, runtimeSpec,
    modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'synthetic', key: 'fixture' } }) } });
  const open = patch => adapter.createSession({ identity: {}, native: { runner: { openOptions: { cwd, ...patch } } } });
  for (const patch of [{}, { accessPolicy: rules.create('standard', cwd) }, { accessPolicy, taskRef: 't' },
    { accessPolicy, automationId: 'auto' }, { accessPolicy, readOnly: true }])
    await assert.rejects(open(patch), { code: 'ACCESS_POLICY_UNSUPPORTED' });
  const session = await open({ accessPolicy });
  t.after(() => session.dispose());
  for (const options of [{ source: 'automation' }, { taskId: 't' }, { controlled: true }, { goalMode: true }])
    assert.equal(session.send({ text: 'example', options }).accepted, false);
  capability = { ...capability, modes: ['standard', 'readonly', 'full'] };
  const receipt = await session.send({ text: 'example' }).completion;
  assert.equal(receipt.ok, false);
  assert.equal(calls.includes('job.dispatch'), false);
});
