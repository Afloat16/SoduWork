'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const catalog = require('../main/agent-runtime/runtime-catalog');
const { scope } = require('../main/platform-connections/runtime.cjs');
const { fixture } = require('./fixture/conversation-send-auth.cjs');

async function openCachedCopy(f) {
  await f.bridge.indexedHistoryRow('imported-snapshot');
  const store = require('../main/conversation/replica-store.cjs').createWorker(path.join(f.root, 'conversation-replicas', 'history.sqlite'));
  const body = Buffer.from(JSON.stringify([{ role: 'user', text: 'Cached private prompt' }, { role: 'assistant', text: 'Cached private answer' }]));
  const pointer = { sha256: require('node:crypto').createHash('sha256').update(body).digest('hex'), size: body.length };
  try {
    assert.equal((await store.importChunk('imported-snapshot', pointer, 0, body.toString('base64'))).ok, true);
    assert.equal((await store.sealImport('imported-snapshot', pointer, { title: 'Cached snapshot', adapterId: 'pi',
      creator: { account: 'fixture-account-a', hub: f.localIdentity().hub }, importedHistory: true })).ok, true);
  } finally { await store.close(); }
  const opened = await f.openInstalled({ chatId: 'imported-snapshot' });
  assert.equal(opened.ok, true, opened.reason);
  const handle = f.bridge.get(opened.ref);
  assert.equal(handle.localReplica, true);
  return handle;
}

test('creator IPC checks explicit and inherited selection before queuing a message', async t => {
  const f = await fixture(t, catalog.runtime('pi')), handle = await f.open();
  const pluginId = 'local:skill-studio';
  const original = handle.snapshot;
  handle.snapshot = () => ({ ...original(), activePlugins: [pluginId] });
  const send = (text, options = {}, inputs = []) => f.handlers.get('pi-session-send')(f.event, handle.ref, text, inputs, options);
  for (const result of [
    await send('Make a skill', { plugins: [{ pluginId }, { pluginId: 'unrelated' }] }),
    await send('Make a skill', { skills: ['other'] }),
    await send('Make a skill', { source: 'automation' }),
    await send('Make a skill', { plugins: [{ pluginId, inputValues: { brief: 'password=synthetic-only' } }] }),
    await send('password=synthetic-only'),
    await send('Make a skill', {}, [{ name: 'config.txt', data: Buffer.from('password=synthetic-only') }]),
  ]) {
    assert.equal(result.ok, false);
    assert.equal(result.notSent, true);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-only/);
  }
  assert.deepEqual(f.turns, []);
  assert.equal((await send('Continue the draft')).ok, true);
  assert.equal((await send('Ordinary chat', { clearPluginSelection: true })).ok, true);
  assert.deepEqual(f.turns.map(row => row.text), ['Continue the draft', 'Ordinary chat']);
});

test('desktop IPC grants eligibility, then the active turn uses the original composer text', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  const pluginTurn = require('../main/pi-session/plugin-turn');
  const calls = [];
  async function activateLast() {
    const { options, text } = f.piSubmissions.at(-1);
    const prepared = await pluginTurn.prepare({
      resolveConnectors: async query => { calls.push(query); return { guide: '' }; },
    }, options, undefined, {}, text);
    assert.equal(prepared.ok, true, prepared.reason);
    prepared.cleanup();
  }
  await f.identity();
  const request = { intentId: 'first-' + require('node:crypto').randomUUID(), text: '查询最近的邮件',
    open: { adapterId: 'pi', modelName: 'fixture-model', cwd: f.root, capabilities: [] }, attachments: [], turn: {} };
  const started = await f.handlers.get('pi-first-send-start')(f.event, request);
  assert.equal(started.ok, true, started.reason);
  assert.equal((await f.handlers.get('pi-first-send-wait')(f.event, request.intentId)).row.status, 'accepted');
  await activateLast();
  assert.equal(calls[0].text, request.text);
  assert.ok(calls[0].submissionId);
  const attached = await f.handlers.get('pi-first-send-attach')(f.event, request.intentId);
  assert.equal(attached.ok, true, attached.reason);
  const handle = f.bridge.get(attached.ref);
  async function send(text, extra = {}, event = f.event) {
    const result = await f.send(handle, text, event, { plugins: [], skills: [],
      submissionId: 'ui-' + require('node:crypto').randomUUID(), ...extra });
    assert.equal(result.ok, true, result.reason);
    await activateLast();
  }
  await send('普通聊天');
  await send('查询 Gmail', { inputPreparation: { userText: '', fallback: true } });
  await send('查询 Gmail', { inputPreparation: { userText: '帮我看看附件' } });
  await send('查询 Gmail', { interactiveConnectors: true, connectorHost: { type: 'ephemeral-plugin' } },
    { ...f.event, senderFrame: {} });
  await send('Read #mail', { interactiveConnectors: true, skills: ['mcp-tools'] },
    { ...f.event, senderFrame: {} });
  assert.equal(calls.length, 1);
  await send('材料'.repeat(3000), { inputPreparation: { userText: '打开第二封' } });
  await send('回复这封邮件');
  await send('Read #mail', { skills: ['mcp-tools'] });
  assert.deepEqual(calls.slice(1).map(call => call.text), ['打开第二封', '回复这封邮件', 'Read #mail']);
  assert.ok(calls.slice(1).every(call => call.submissionId));
});

test('first-send unwraps only the automatic title and preserves the complete native prompt', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  const handle = await f.open();
  const topic = '登录页面Web测试用例设计提示词';
  const text = `<details>\n<summary>${topic}</summary>\n` + '合成提示词正文。\n'.repeat(100) + '</details>';
  const result = await f.send(handle, text);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(f.turns, [{ adapter: 'pi', text }]);
  const title = require('../main/conversation/titles').read(f.app, handle.sessionId);
  assert.equal(title?.title, topic);
  assert.equal(title?.generatedTitle, topic);
});

test('native requirement IPC keeps the chosen provider through attachment preparation and queue capture', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  const handle = await f.open();
  const model = 'glm-5.3-flash', task = {id:'task', title:'Write an example', status:'todo',
    ownerClientId:f.localIdentity().clientId, workRouting:{}};
  const selection = require('../main/conversation/model-selection').create({
    name:model, providerId:'company', model:{id:model},
    resolve:async name => ({ok:true, model:{id:name}}),
  });
  const receipts = [], original = global.fetch;
  t.mock.method(global, 'fetch', async (url, options) => {
    if (url.endsWith('/tasks/task')) return Response.json(task);
    if (url.endsWith('/tasks/task/attachments')) {
      assert.equal((await selection.select(model, 'other')).ok, true);
      return Response.json([]);
    }
    if (url.endsWith('/tasks/task/conversation-turn')) {
      receipts.push(JSON.parse(options.body));
      return Response.json({ok:true, task, turn:{state:'queued'}});
    }
    return original(url, options);
  });
  const result = await f.send(handle, 'Start', f.event, {taskId:'task', submissionId:'assigned-turn',
    taskExecution:{source:'task-dispatch', agentId:'local:pi', model, modelProviderId:'company'}});
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(receipts.map(row => row.action), ['prepare']);
  assert.doesNotMatch(JSON.stringify(receipts), /company|other/);
  assert.equal(f.piSubmissions.length, 1);
  const captured = selection.captureTurn(f.piSubmissions[0].options);
  assert.equal(selection.view().providerId, 'other');
  assert.equal(captured.modelName, model);
  assert.equal(captured.modelProviderId, 'company');
  assert.equal(f.turns.length, 1);
});

test('confirmed task materials are rejected before issuing an existing cloud continuation', async t => {
  const cloudSends = [];
  let cloudSessionId;
  const f = await fixture(t, catalog.runtime('pi'), false, undefined, undefined, {
    guard: handle => handle.sessionId === cloudSessionId,
    send: async (_handle, text) => { cloudSends.push(text); return { ok: true, accepted: true }; },
  });
  const handle = await f.open();
  cloudSessionId = handle.sessionId;
  const send = options => f.handlers.get('pi-session-send')(f.event, handle.ref, 'Continue', [], options);
  const refused = await send({ taskId: 'fixture-task', taskExecution: { inputManifest: [] } });
  assert.equal(refused.ok, false);
  assert.equal(refused.notSent, true);
  assert.match(refused.reason, /派发材料/);
  assert.deepEqual(cloudSends, []);
  assert.deepEqual(f.turns, []);
  assert.equal((await send({})).ok, true);
  assert.deepEqual(cloudSends, ['Continue']);
});

test('installed first-send IPC dispatches one native Pi turn, attaches it, and rejects a foreign window', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  await f.identity();
  const request = { intentId: 'first-' + require('node:crypto').randomUUID(), text: 'new durable turn',
    open: { adapterId: 'pi', modelName: 'fixture-model', cwd: f.root, capabilities: [] },
    attachments: [], turn: {} };
  const invoke = (name, input, sender = f.event) => f.handlers.get('pi-first-send-' + name)(sender, input);
  assert.equal((await invoke('start', request, {})).ok, false);
  const saved = await invoke('start', request); assert.equal(saved.ok, true, saved.reason);
  const receipt = await invoke('wait', request.intentId);
  assert.equal(receipt.row.status, 'accepted', receipt.row.reason);
  const attached = await invoke('attach', request.intentId);
  assert.equal(attached.ok, true, attached.reason); assert.equal(attached.sessionId, receipt.row.sessionId);
  assert.equal((await invoke('start', request)).ok, true);
  assert.equal(f.turns.filter(turn => turn.text === request.text).length, 1);
  f.switchAccount(); await f.identity();
  assert.equal((await invoke('list')).rows?.some(row => row.intentId === request.intentId), false);
});

test('first-send reports an unreachable Hub and admits the same draft once after recovery', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  await f.identity();
  f.expire();
  f.fail(new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNREFUSED' }) }));
  const request = { intentId: 'first-' + require('node:crypto').randomUUID(), text: 'Offline draft',
    open: { adapterId: 'pi', modelName: 'fixture-model', cwd: f.root, capabilities: [] }, attachments: [], turn: {} };
  const call = (name, input) => f.handlers.get('pi-first-send-' + name)(f.event, input);
  const failed = await call('start', request);
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /无法连接 SoduWork 服务/);
  assert.equal(f.turns.length, 0);
  f.fail('');
  const retried = await call('start', request);
  assert.equal(retried.ok, true, retried.reason);
  assert.equal((await call('wait', request.intentId)).row.status, 'accepted');
  assert.equal((await call('start', request)).ok, true);
  assert.deepEqual(f.turns.map(turn => turn.text), [request.text]);
});

test('first-send refuses a draft when renewal returns a different account on the same device', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  await f.identity();
  f.expire();
  f.rebindOnRenewal();
  const request = { intentId: 'first-' + require('node:crypto').randomUUID(), text: 'Private offline draft',
    open: { adapterId: 'pi', modelName: 'fixture-model', cwd: f.root, capabilities: [] }, attachments: [], turn: {} };
  const result = await f.handlers.get('pi-first-send-start')(f.event, request);
  assert.equal(result.ok, false);
  assert.match(result.reason, /账号/);
  assert.equal(f.turns.length, 0);
});

test('a local workflow refuses an invalid first prompt before admission and accepts an edited retry', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  await f.identity();
  const plugin = require('../main/personal-plugins').create(f.app, { template: 'workflow', key: 'first-workflow',
    name: 'First workflow', version: '1.0.0', description: 'Prepare a short report', instructions: 'Write a short report.' }).plugin;
  const intentId = 'first-' + require('node:crypto').randomUUID();
  const turn = { plugins: [{ pluginId: plugin.pluginId }] };
  const request = { intentId, text: 'a'.repeat(20001), open: { adapterId: 'pi', modelName: 'fixture-model',
    cwd: f.root, capabilities: [] }, attachments: [], turn };
  const call = (name, ...args) => f.handlers.get('pi-first-send-' + name)(f.event, ...args);
  assert.equal((await call('start', request)).ok, true);
  const refused = (await call('wait', intentId)).row;
  assert.equal(refused.status, 'failed');
  assert.equal(refused.canAttachFailed, true);
  assert.match(refused.reason, /20000/);
  assert.equal(f.turns.length, 0);
  const attached = await call('attach', intentId, refused.attemptId);
  assert.equal(attached.ok, true);
  const edited = await call('retry-in-place', intentId, refused.attemptId, attached.ref, 'Write a brief', [],
    { ...turn, submissionId: 'ui-' + require('node:crypto').randomUUID() });
  assert.equal(edited.ok, true, edited.reason);
  assert.ok(edited.workflowRun);
});

test('ordinary first-send IPC forwards the entire long composer message to the native runtime', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  await f.identity();
  const text = '文'.repeat(1_000_001) + '结束';
  const request = { intentId: 'first-' + require('node:crypto').randomUUID(), text,
    open: { adapterId: 'pi', modelName: 'fixture-model', cwd: f.root, capabilities: [] },
    attachments: [], turn: { inputPreparation: { userText: text } } };
  const saved = await f.handlers.get('pi-first-send-start')(f.event, request);
  assert.equal(saved.ok, true, saved.reason);
  const result = await f.handlers.get('pi-first-send-wait')(f.event, request.intentId);
  assert.equal(result.row.status, 'accepted', result.row.reason);
  assert.equal(f.turns.length, 1); assert.ok(f.turns[0].text === text);
});

test('ordinary first-send accepts the original foreground full-access receipt and never persists it for a later retry', async t => {
  let confirmations = 0;
  const f = await fixture(t, catalog.runtime('pi'), false, async () => { confirmations++; return true; });
  await f.identity();
  const events = new EventEmitter(); f.event.sender.on = events.on.bind(events);
  const draftId = 'sample-first-send';
  const consent = await f.handlers.get('pi-session-confirm-new-chat-access')(f.event, { draftId, adapterId: 'pi' });
  assert.equal(consent.ok, true, consent.reason);
  const base = { intentId: 'first-' + require('node:crypto').randomUUID(), text: 'full access first turn',
    open: { adapterId: 'pi', modelName: 'fixture-model', cwd: f.root, accessMode: 'full', accessDraftId: draftId,
      accessConsentId: consent.consentId }, attachments: [], turn: {} };
  const start = f.handlers.get('pi-first-send-start'), wait = f.handlers.get('pi-first-send-wait');
  assert.equal((await start(f.event, base)).ok, true);
  const result = await wait(f.event, base.intentId); assert.equal(result.row.status, 'accepted', result.row.reason);
  assert.equal(confirmations, 1); assert.equal(f.turns.length, 1);
  const second = { ...base, intentId: 'first-' + require('node:crypto').randomUUID() };
  await start(f.event, second);
  assert.equal((await wait(f.event, second.intentId)).row.status, 'failed', 'one-shot grant cannot start a second chat');
  assert.equal(f.turns.length, 1);
  const root = path.join(f.root, 'first-send-requests');
  for (const owner of fs.readdirSync(root)) for (const file of fs.readdirSync(path.join(root, owner))) {
    if (file.endsWith('.json')) assert.ok(!fs.readFileSync(path.join(root, owner, file), 'utf8').includes(consent.consentId));
  }
});

test('refreshing ordinary history and first-send associations cannot renew expired desktop credentials', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  await f.identity(); f.expire();
  const enrollments = f.enrollments();
  const lists = await Promise.all(['list', 'associations'].map(action => f.handlers.get('pi-first-send-' + action)(f.event)));
  const ack = await f.handlers.get('pi-first-send-ack-associations')(f.event, 'first-' + require('node:crypto').randomUUID(), '');
  assert.equal(ack.ok, false);
  assert.equal(f.enrollments(), enrollments, 'history reads must stay offline');
  assert.ok(lists.every(reply => reply.ok && reply.rows.length === 0));
});

test('production installed cached readonly snapshots load the original transcript without invoking a model', async t => {
  const f = await fixture(t, catalog.runtime('pi')), handle = await openCachedCopy(f);
  const snapshot = () => f.handlers.get('pi-session-snapshot')(f.event, handle.ref, { messageLimit: 200 });
  const result = await snapshot();
  assert.equal(result.ok, true);
  assert.deepEqual(result.snapshot.messages.map(row => row.text), ['Cached private prompt', 'Cached private answer']);
  assert.equal(result.snapshot.execution.readOnly, true);
  const calls = [], restore = [];
  for (const [name, key] of [['../main/pi-session/skill-turn', 'names'],
    ['../main/pi-session/plugin-context', 'inputSelections'], ['../main/pi-session/task-input', 'prepare'],
    ['../main/pi-session/attachments', 'stage']]) {
    const dependency = require(name), original = dependency[key];
    dependency[key] = (...args) => { calls.push(key); return original(...args); };
    restore.push(() => { dependency[key] = original; });
  }
  const originalSend = handle.send;
  handle.send = (...args) => { calls.push('send'); return originalSend(...args); };
  let denied;
  try {
    denied = await f.handlers.get('pi-session-send')(f.event, handle.ref, 'Cannot execute a cached copy', [],
      { skills: ['fixture-skill'], plugins: [{ pluginId: 'fixture-plugin', inputValues: { key: 'value' } }], taskId: 'fixture-task' });
  } finally { for (const undo of restore) undo(); handle.send = originalSend; }
  assert.equal(denied.ok, false); assert.equal(denied.accepted, false); assert.equal(denied.notSent, true);
  assert.match(denied.reason, /只读/);
  assert.deepEqual(calls, [], 'trusted passive views are rejected before skills, plugins, tasks, attachment staging or send');
  assert.deepEqual(f.turns, []);
  f.expire(); await f.identity();
  assert.equal((await snapshot()).ok, true, 'renewing the same account preserves passive snapshot access');
});

test('a second account can page its desktop preview without granting embedded windows or transfer access', async t => {
  const f = await fixture(t, catalog.runtime('pi')), id = 'desktop-preview-owner-a';
  const history = f.installed.deviceHistory, owner = await f.identity();
  const [row] = await history.register([{ id, adapterId: 'pi', count: 220, workOwner: scope(owner),
    creator: { account: 'fixture-account-a', hub: owner.hub } }]);
  const messages = Array.from({ length: 220 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: 'Line ' + i }));
  assert.equal((await history.store.saveDeviceHistory(id, { snapshot: { messages, tools: [] },
    coverage: { complete: true } }, { expectedRevision: row.replicaRevision })).ok, true);
  assert.equal((await f.login()).ok, true);
  const opened = await f.openInstalled({ chatId: id, historyIntent: 'view' });
  assert.equal(opened.ok, true, opened.reason);
  assert.equal(opened.snapshot.execution.canContinueOnDevice, true);
  assert.equal(opened.snapshot.messages.length, 100);
  const snapshot = event => f.handlers.get('pi-session-snapshot')(event, opened.ref, { messageLimit: 220 });
  const page = await snapshot(f.event);
  assert.equal(page.ok, true);
  assert.equal(page.snapshot.messages.length, 220);
  assert.equal(page.snapshot.messages[0].text, 'Line 0');
  await assert.rejects(Promise.resolve().then(() => snapshot({ ...f.event, senderFrame: {} })), /账号|归属/);
  await assert.rejects(history.exportPortable(id), /账号|归属/);
  assert.equal(f.frames.some(frame => frame.channel === 'pi-session-event' && frame.data.ref === opened.ref), false);
  assert.deepEqual(f.turns, []);
});

test('the desktop sidebar pages an oversized legacy Pi archive without resuming or replacing it', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  const history = f.installed.deviceHistory, owner = await f.identity(), id = 'oversized-upgrade';
  const file = path.join(f.root, 'pi-agent', 'sessions', 'fixture', id + '.jsonl');
  const line = value => JSON.stringify(value) + '\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'wx');
  try {
    fs.writeSync(fd, line({ type: 'session', id, cwd: f.root }));
    for (let i = 0; i < 125; i++) {
      fs.writeSync(fd, line({ type: 'message', id: 'm-' + i, message: {
        role: i % 2 ? 'assistant' : 'user', content: 'Saved line ' + i,
      } }));
    }
    // Large tool results can outgrow the complete snapshot even for a short conversation.
    const tool = Buffer.from(line({ type: 'message', message: {
      role: 'toolResult', toolName: 'read', toolCallId: 'synthetic-read',
      content: [{ type: 'text', text: 'x'.repeat(64 * 1024) }],
    } }));
    for (let bytes = 0; bytes < 128 * 1024 * 1024; bytes += tool.length) fs.writeSync(fd, tool);
  } finally { fs.closeSync(fd); }
  const digest = async () => {
    const hash = require('node:crypto').createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  };
  const original = await digest();
  t.mock.method(f.engine, 'historyEntry', require('../main/pi-session/session').historyEntry);
  const pages = require('../main/conversation/oversized-pi-pages.cjs'), createPages = pages.create;
  const pageGuards = [];
  const builds = t.mock.method(pages, 'create', async options => {
    const reader = await createPages(options);
    pageGuards.push(options.guard);
    if (reader.rebind) {
      const bind = reader.rebind;
      t.mock.method(reader, 'rebind', (guard, entry) => { pageGuards.push(guard); return bind(guard, entry); });
    }
    return reader;
  });
  await history.register([{ id, adapterId: 'pi', cwd: f.root, path: file, count: 125,
    workOwner: scope(owner), creator: { account: 'fixture-account-a', hub: owner.hub } }]);

  for (let attempt = 0; attempt < 2; attempt++) {
    const preview = await f.openInstalled({ chatId: id, historyIntent: 'view' });
    assert.equal(preview.ok, true, preview.reason);
    assert.equal(preview.snapshot.execution.readOnly, true);
    assert.equal(preview.snapshot.execution.canContinueOnDevice, false);
    assert.equal(preview.snapshot.historyRecovery.incomplete, true);
    assert.equal(preview.snapshot.historyRecovery.reasonCode, 'HISTORY_TOO_LARGE');
    assert.equal(preview.snapshot.history.totalMessages, 125);
    assert.equal(preview.snapshot.messages.at(-1).text, 'Saved line 124');
    const first = await f.handlers.get('pi-session-snapshot')(f.event, preview.ref, { messageEnd: 25, messageLimit: 25 });
    assert.equal(first.ok, true, first.reason);
    assert.equal(first.snapshot.messages.length, 25);
    assert.equal(first.snapshot.messages[0].text, 'Saved line 0');
    assert.equal(first.snapshot.messages.at(-1).text, 'Saved line 24');
    const send = await f.handlers.get('pi-session-send')(f.event, preview.ref, 'Should not run', [], {});
    assert.equal(send.accepted, false);
    await f.handlers.get('pi-session-release')(f.event, preview.ref);
    await f.bridge.get(preview.ref)?.close();
    assert.throws(pageGuards[attempt], /会话已关闭/);
  }
  const firstIndex = await builds.mock.calls[0].result;
  assert.equal(builds.mock.callCount(), firstIndex.reusableOnDisk && process.env.SODUWORK_DISABLE_HISTORY_TAIL_INDEX !== '1' ? 1 : 2);
  const resume = await f.openInstalled({ chatId: id, historyIntent: 'continue', adapterId: 'pi' });
  assert.equal(resume.ok, false, 'A preview cannot authorize resuming a partial history');
  assert.deepEqual(f.turns, []);
  assert.equal(await digest(), original);
  assert.ok(!(await history.store.deviceHistory(id))?.coverage?.complete);

  const fresh = await f.openInstalled({ cwd: f.root, adapterId: 'pi' });
  assert.equal(fresh.ok, true, fresh.reason);
  assert.notEqual(fresh.sessionId, id);
  const handle = f.bridge.get(fresh.ref);
  assert.equal(handle.cwd, f.root);
  assert.deepEqual(handle.snapshot().messages, []);
  assert.equal((await f.send(handle, 'Start a separate task', f.event)).accepted, true);
  assert.deepEqual(f.turns, [{ adapter: 'pi', text: 'Start a separate task' }]);
  assert.equal(await digest(), original);

  const switched = 'switched-upgrade', retired = path.join(path.dirname(file), switched + '.jsonl');
  fs.writeFileSync(retired, line({ type: 'session', id: switched, cwd: f.root }) +
    line({ type: 'message', message: { role: 'user', content: 'Verified earlier segment' } }));
  await require('../main/conversation/runtime-segments').save(f.app, {
    version: 1, id: switched, owner: scope(owner), cwd: f.root, originAdapter: 'pi', at: 1,
    segments: [{ adapterId: 'pi', sessionId: switched, path: retired }],
    active: { adapterId: 'pi', sessionId: id, path: file },
    prefix: { messages: [], tools: [] },
  });
  await history.register([{ id: switched, adapterId: 'pi', cwd: f.root, path: retired, count: 126,
    workOwner: scope(owner), creator: { account: 'fixture-account-a', hub: owner.hub } }]);
  const tooLarge = { code: 'HISTORY_TOO_LARGE' };
  const [mixed] = await Promise.all([
    f.openInstalled({ chatId: switched, historyIntent: 'view' }),
    assert.rejects(history.read(switched, { accountOnly: true }), tooLarge),
    assert.rejects(history.read(switched), tooLarge),
  ]);
  assert.equal(mixed.ok, true, mixed.reason);
  assert.equal(mixed.snapshot.historyRecovery.reasonCode, 'HISTORY_TOO_LARGE');
  assert.equal(mixed.snapshot.execution.canContinueOnDevice, false);
  assert.deepEqual(mixed.snapshot.messages.map(message => message.text), ['Verified earlier segment']);
  await f.handlers.get('pi-session-release')(f.event, mixed.ref);
  assert.ok(!(await history.store.deviceHistory(switched))?.coverage?.complete);

  // The catalog predates a late private task binding; the native file controls access.
  fs.appendFileSync(file, line({ type: 'custom', customType: 'soduwork.task.binding', data: { taskId: 'private-task' } }));
  assert.equal((await f.login()).ok, true);
  const other = await f.openInstalled({ chatId: id, historyIntent: 'view' });
  assert.equal(other.ok, false);
  assert.equal(other.snapshot, undefined);
});

test('an owner can start a fresh chat when opaque extension history exceeds the complete limit', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  const history = f.installed.deviceHistory, owner = await f.identity(), id = 'oversized-extension';
  const file = path.join(f.root, 'pi-agent', 'sessions', 'fixture', id + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'wx');
  try {
    fs.writeSync(fd, JSON.stringify({ type: 'session', id, cwd: f.root }) + '\n');
    fs.writeSync(fd, JSON.stringify({ type: 'message', message: { role: 'user', content: 'hidden conversation' } }) + '\n');
    fs.writeSync(fd, '{"type":"custom","customType":"third-party.private-state","data":"');
    const chunk = Buffer.alloc(1024 * 1024, 120);
    for (let i = 0; i < 128; i++) fs.writeSync(fd, chunk);
    fs.writeSync(fd, '"}\n');
  } finally { fs.closeSync(fd); }
  const lookup = require('../main/pi-session/session').historyEntry;
  t.mock.method(f.engine, 'historyEntry', lookup);
  // Reproduce equivalent long/short userData spellings even on CI hosts
  // whose temp directory has a single spelling. Links inside pi-agent are unsafe.
  const aliasDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-catalog-spelling-'));
  t.after(() => fs.rmSync(aliasDir, { recursive: true, force: true }));
  const alias = path.join(aliasDir, 'profile'), linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(fs.realpathSync(f.root), alias, linkType);
  const catalogPath = path.join(alias, path.relative(f.root, file));
  const linked = path.join(f.root, 'pi-agent', 'linked-folder');
  fs.symlinkSync(fs.realpathSync(path.dirname(file)), linked, linkType);
  const otherFile = path.join(path.dirname(file), 'unrelated.jsonl');
  fs.writeFileSync(otherFile, JSON.stringify({ type: 'session', id: 'unrelated' }));
  for (const wrongPath of [path.join(linked, path.basename(file)), otherFile])
    assert.equal((await lookup(f.app, id, { strict: true, knownOversizedPath: wrongPath })).oversizedCandidate, undefined);
  await history.register([{ id, adapterId: 'pi', cwd: f.root, path: catalogPath, count: 1,
    workOwner: scope(owner), creator: { account: 'fixture-account-a', hub: owner.hub } }]);
  const open = () => f.openInstalled({ chatId: id, historyIntent: 'view' });
  // Even a successful ownership-only pass cannot return a handle, workspace or text.
  assert.deepEqual(await open(), { ok: false, code: 'HISTORY_TOO_LARGE', reason: '历史超过本机完整保存上限，原档案保持不变' });
  await assert.rejects(history.read(id, { accountOnly: true }), { code: 'NATIVE_HISTORY_UNAVAILABLE' });
  fs.appendFileSync(file, JSON.stringify({ type: 'custom', customType: 'soduwork.task.binding', data: { taskId: 'private' } }) + '\n');
  const privateResult = await open();
  assert.equal(privateResult.ok, false);
  assert.notEqual(privateResult.code, 'HISTORY_TOO_LARGE');
  assert.equal(privateResult.snapshot, undefined);
  assert.deepEqual(f.turns, []);
});

test('a retired Pi registration grants an oversized text view and a blank independent draft', async t => {
  const f = await fixture(t, catalog.runtime('pi')), who = await f.identity();
  const history = f.installed.deviceHistory, id = 'retired-original-pi';
  const crypto = require('node:crypto'), digest = value => crypto.createHash('sha256').update(value).digest('hex');
  const retired = 'retired-fixture-device', legacy = require('../main/platform-connections/runtime.cjs').legacyScope(who.hub, retired, who);
  const backup = path.join(f.root, 'device-auth.json.bak');
  const registration = JSON.stringify({ v: 1, profiles: { [digest(who.hub).slice(0, 24)]: { hub: who.hub, clientId: retired } } });
  fs.writeFileSync(backup, registration);
  const binding = path.join(f.root, 'session-memory-bindings', digest(id) + '.json');
  fs.mkdirSync(path.dirname(binding), { recursive: true });
  fs.writeFileSync(binding, JSON.stringify({ owner: legacy, ids: [] }));
  const cwd = path.join(f.root, 'original-private-workspace');
  fs.mkdirSync(cwd);
  const file = path.join(f.root, 'pi-agent', 'sessions', 'fixture', id + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = value => JSON.stringify(value) + '\n';
  const entry = owner => ({ type: 'custom', customType: 'soduwork.work-entry', data: { version: 1, owner } });
  const fd = fs.openSync(file, 'wx');
  try {
    fs.writeSync(fd, line({ type: 'session', id, cwd }) + line(entry(legacy)) +
      line({ type: 'message', message: { role: 'user', content: 'original request',
        attachments: [{ name: 'previous-file.pdf', path: path.join(cwd, 'previous-file.pdf') }] } }));
    const block = Buffer.alloc(1024 * 1024, 'x');
    fs.writeSync(fd, '{"type":"message","message":{"role":"toolResult","content":[{"type":"text","text":"');
    for (let i = 0; i < 128; i++) fs.writeSync(fd, block);
    fs.writeSync(fd, '"}]}}\n' + line({ type: 'message', message: { role: 'assistant', content: 'visible answer' } }));
  } finally { fs.closeSync(fd); }
  t.mock.method(f.engine, 'historyEntry', require('../main/pi-session/session').historyEntry);
  await history.register([{ id, adapterId: 'pi', path: file, cwd, count: 2, workOwner: scope(who),
    creator: { account: 'fixture-account-a', hub: who.hub } }]);
  const open = () => f.openInstalled({ chatId: id, historyIntent: 'view' });
  const view = await open();
  assert.equal(view.ok, true, view.reason);
  assert.deepEqual(view.snapshot.messages.map(message => message.text), ['original request', 'visible answer']);
  assert.equal(view.snapshot.execution.canContinueOnDevice, false);

  const workdir = purpose => f.handlers.get('pi-session-open-session-workdir')(f.event, view.ref, purpose);
  const independent = await workdir('new-chat');
  assert.deepEqual(independent, { ok: true });
  assert.equal((await workdir()).ok, false);
  assert.equal((await f.handlers.get('pi-session-send')(f.event, view.ref, 'must not execute', [], {})).accepted, false);
  assert.equal((await f.openInstalled({ chatId: id, historyIntent: 'continue', adapterId: 'pi' })).ok, false);
  const draft = await f.openInstalled({ adapterId: 'pi' });
  assert.equal(draft.ok, true, draft.reason);
  assert.notEqual(f.bridge.get(draft.ref).cwd, cwd);
  assert.deepEqual(draft.snapshot.messages, []);
  assert.doesNotMatch(JSON.stringify(draft.snapshot), /previous-file\.pdf|original-private-workspace/);
  assert.deepEqual(f.turns, []);

  const snapshot = async () => f.handlers.get('pi-session-snapshot')(f.event, view.ref, { messageLimit: 2 });
  fs.writeFileSync(backup, registration.replace(retired, 'x'.repeat(retired.length)));
  assert.equal((await snapshot()).ok, true, 'Local text does not depend on a retired device registration');
  assert.deepEqual(await workdir('new-chat'), { ok: true });
  fs.writeFileSync(backup, registration);
  fs.appendFileSync(file, line(entry('b'.repeat(32))));
  await assert.rejects(snapshot, /变化|重新打开/, 'An altered archive invalidates the previous page');
  const conflict = await open();
  assert.equal(conflict.ok, true, conflict.reason);
  assert.equal(conflict.sharedOnDevice, true);
  assert.equal(conflict.snapshot.execution.canContinueOnDevice, false);
  assert.deepEqual(await f.handlers.get('pi-session-open-session-workdir')(f.event, conflict.ref, 'new-chat'), { ok: true });
});

async function signedOutArchive(f, id) {
  const history = f.installed.deviceHistory, owner = await f.identity();
  const [row] = await history.register([{id, adapterId:'pi', count:220, workOwner:scope(owner),
    creator:{account:'fixture-account-a', hub: owner.hub}}]);
  const messages = Array.from({length:220}, (_,i) => ({role:i%2 ? 'assistant' : 'user', text:'Device line ' + i}));
  assert.equal((await history.store.saveDeviceHistory(id, {snapshot:{messages,tools:[]}, coverage:{complete:true}},
    {expectedRevision:row.replicaRevision})).ok, true);
  await history.register([{id:id+'-protected', adapterId:'pi', count:1, taskRef:'private-task',
    workOwner:scope(owner), creator:row.creator}]);
  assert.equal((await f.logout()).ok, true);
  assert.equal(require('../main/conversation/history-access').actor(f.app).readScope, '');
}

test('a signed-out trusted desktop can view an explicit local import without starting its source', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  const original = await openCachedCopy(f);
  await original.close();
  assert.equal((await f.logout()).ok, true);
  const chatId = 'imported-snapshot';
  const preview = await f.openInstalled({ chatId, historyIntent: 'view' });
  assert.equal(preview.ok, true, preview.reason);
  assert.equal(preview.sharedOnDevice, true);
  assert.equal(preview.snapshot.execution.canContinueOnDevice, false);
  assert.deepEqual(preview.snapshot.messages.map(message => message.text), ['Cached private prompt', 'Cached private answer']);
  assert.equal((await f.openInstalled({ chatId, historyIntent: 'continue' })).ok, false);
  assert.deepEqual(f.turns, []);
  await f.handlers.get('pi-session-release')(f.event, preview.ref);
});

test('a signed-out trusted desktop reads local task and ordinary history without execution rights', async t => {
  const f = await fixture(t, catalog.runtime('pi')), id = 'guest-native';
  await signedOutArchive(f, id);
  const call = (method, ...args) => f.handlers.get(method)(f.event, ...args);
  const denied = async promise => {
    const result = await Promise.resolve().then(promise).catch(() => ({ok:false}));
    assert.equal(result?.ok, false);
  };
  const application = await call('pi-session-open-application', id);
  assert.equal(application.ok, true, application.reason); assert.equal(application.handled, false);
  const cards = await call('pi-session-work-cards', id);
  assert.equal(cards.ok, true, cards.reason);
  assert.deepEqual(cards.cards, []);
  const taskCards = await call('pi-session-work-cards', id+'-protected');
  assert.equal(taskCards.ok, true, taskCards.reason);
  assert.deepEqual(taskCards.cards, []);
  const taskPreview = await f.openInstalled({chatId:id+'-protected', historyIntent:'view'});
  assert.equal(taskPreview.ok, true, taskPreview.reason);
  assert.equal(taskPreview.sharedOnDevice, true);
  assert.equal(taskPreview.snapshot.execution.canContinueOnDevice, false);
  await denied(() => call('pi-session-send', taskPreview.ref, 'guest attempt', [], { taskId: 'private-task' }));
  await call('pi-session-release', taskPreview.ref);
  const opened = await f.openInstalled({chatId:id, historyIntent:'view'});
  assert.equal(opened.ok, true, opened.reason); assert.equal(opened.snapshot.execution.canContinueOnDevice, false);
  assert.equal(opened.snapshot.messages.length, 100);
  const ref = opened.ref;
  const stranger = {...f.event, senderFrame:{}};
  await denied(() => f.handlers.get('pi-session-open')(stranger, {chatId:id, historyIntent:'view'}));
  await denied(() => f.handlers.get('pi-session-snapshot')(stranger, ref, {messageLimit:220}));
  await denied(() => call('pi-session-send', ref, 'guest attempt', [], {}));
  await denied(() => call('pi-session-grants', ref, 'pi', 1));
  await denied(() => f.openInstalled({chatId:id, historyIntent:'continue', adapterId:'pi'}));
  const page = await call('pi-session-snapshot', ref, {messageLimit:220});
  assert.equal(page.ok, true, page.reason); assert.equal(page.snapshot.messages.length, 220);
  assert.equal(page.snapshot.messages[0].text, 'Device line 0');
  assert.deepEqual(f.turns, []);
  await call('pi-session-release', ref); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.bridge.get(ref), null);
});

test('signed-out pending desktop history pages are invalidated across account and Hub changes', async t => {
  for (const change of ['account','hub']) await t.test(change, async t => {
    const f = await fixture(t, catalog.runtime('pi')), id = 'guest-page-' + change;
    await signedOutArchive(f, id);
    const opened = await f.openInstalled({chatId:id, historyIntent:'view'});
    assert.equal(opened.ok, true, opened.reason);
    const handle = f.bridge.get(opened.ref), load = handle.loadHistory.bind(handle);
    let ready, resume;
    const started = new Promise(resolve => { ready=resolve; }), wait = new Promise(resolve => { resume=resolve; });
    handle.loadHistory = async value => { const result = await load(value); ready(); await wait; return result; };
    const result = Promise.resolve().then(() => f.handlers.get('pi-session-snapshot')(f.event, opened.ref, {messageLimit:220}));
    await Promise.race([started, result.then(() => { throw Error('Page returned before the identity change'); })]);
    if (change === 'account') assert.equal((await f.login()).ok, true);
    else assert.equal((await f.enrollHub('http://127.0.0.1:10')).ok, true);
    resume(); await assert.rejects(result, /账号|服务|切换|登录/);
    assert.equal((await f.handlers.get('pi-session-release')(f.event, opened.ref)).ok, true);
    assert.equal(f.bridge.get(opened.ref), null);
    assert.deepEqual(f.turns, []);
  });
});

test('a native archive page belongs to the attached desktop frame through delivery', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  const opened = await f.openInstalled({ adapterId: 'pi' });
  assert.equal(opened.ok, true, opened.reason);
  const handle = f.bridge.get(opened.ref);
  const page = event => f.handlers.get('pi-session-snapshot')(event, handle.ref, { messageEnd: 1 });
  const original = handle.readHistoryPage.bind(handle);
  let release, calls = 0;
  handle.readHistoryPage = async options => {
    calls++;
    if (calls === 2) await new Promise(resolve => { release = resolve; });
    return original(options);
  };
  assert.equal((await page({ ...f.event, senderFrame: {} })).ok, false);
  assert.equal(calls, 0);
  assert.equal((await page(f.event)).ok, true);
  const pending = page(f.event);
  f.closeWindow(); release();
  await assert.rejects(pending, /会话已变化/);
  assert.equal((await page(f.event)).ok, false);
  assert.equal(calls, 2);
});

test('an expired cached readonly view cannot publish a transcript before credentials are renewed', async t => {
  const f = await fixture(t, catalog.runtime('pi')), handle = await openCachedCopy(f);
  f.expire();
  await assert.rejects(Promise.resolve().then(() => f.handlers.get('pi-session-snapshot')(f.event, handle.ref)),
    /账号|服务|切换|失效|登录/);
  assert.deepEqual(f.turns, []);
});

test('a pending cached readonly snapshot accepts same-account renewal without granting send authority', async t => {
  const f = await fixture(t, catalog.runtime('pi')), handle = await openCachedCopy(f);
  const original = handle.loadHistory.bind(handle);
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  handle.loadHistory = async options => { await original(options); entered(); await gate; };
  const pending = Promise.resolve().then(() => f.handlers.get('pi-session-snapshot')(f.event, handle.ref));
  await started;
  f.expire(); await f.identity(); release();
  const result = await pending;
  assert.equal(result.ok, true);
  assert.deepEqual(result.snapshot.messages.map(row => row.text), ['Cached private prompt', 'Cached private answer']);
  assert.equal(result.snapshot.execution.readOnly, true);
  const denied = await f.handlers.get('pi-session-send')(f.event, handle.ref, 'Cannot execute after renewal', [], {});
  assert.equal(denied.ok, false); assert.equal(denied.notSent, true);
  assert.deepEqual(f.turns, []);
});

test('closing the owning desktop window detaches a passive cached view without treating it as active execution', async t => {
  const f = await fixture(t, catalog.runtime('pi')), handle = await openCachedCopy(f);
  assert.doesNotThrow(() => f.closeWindow(), 'the installed window-close handler must detach a passive history view');
  assert.equal(handle.status(), 'idle');
  assert.equal(handle.inFlight(), false);
  assert.deepEqual(f.turns, []);
});

test('an in-flight cached snapshot cannot return content after account, Hub or logout scope changes', async t => {
  for (const change of ['account', 'hub', 'logout']) await t.test(change, async t => {
    const f = await fixture(t, catalog.runtime('pi')), handle = await openCachedCopy(f);
    const original = handle.loadHistory.bind(handle);
    let release, entered;
    const gate = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    handle.loadHistory = async options => { await original(options); entered(); await gate; };
    const pending = Promise.resolve().then(() => f.handlers.get('pi-session-snapshot')(f.event, handle.ref));
    const outcome = pending.then(value => ({ value }), error => ({ error }));
    await Promise.race([started, outcome.then(result => { if (result.error) throw result.error; throw Error('Expected a pending history read'); })]);
    if (change === 'account') assert.equal((await f.login()).ok, true);
    else if (change === 'hub') assert.equal((await f.enrollHub('http://127.0.0.1:10')).ok, true);
    else assert.equal((await f.logout()).ok, true);
    release();
    const result = await outcome;
    assert.ok(result.error, 'a captured readonly snapshot cannot cross an identity change');
    assert.match(result.error.message, /账号|服务|切换|登录/);
    assert.deepEqual(f.turns, []);
  });
});

test('production installed open keeps token refresh usable and blocks old-account events and ref controls', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  const opened = await f.openInstalled({ adapterId: 'pi' });
  assert.equal(opened.ok, true, opened.reason);
  const handle = f.bridge.get(opened.ref);
  assert.ok(handle, 'the production open registers its runtime handle');
  const snapshot = () => f.handlers.get('pi-session-snapshot')(f.event, handle.ref);
  assert.equal(snapshot().ok, true);

  f.expire();
  await f.identity();
  assert.equal(snapshot().ok, true, 'renewing the same account token preserves access to the handle');
  f.emit(handle, 'turn-finished');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.frames.some(row => row.channel === 'pi-session-event' && row.data.ref === handle.ref),
    'the installed observer publishes while its account still owns the handle');

  f.frames.length = 0;
  f.emit(handle, 'block');
  assert.equal((await f.login()).ok, true);
  await new Promise(resolve => setTimeout(resolve, 30));
  f.emit(handle, 'turn-finished');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.frames.filter(row => row.channel === 'pi-session-event').length, 0,
    'both the scheduled pre-switch frame and the later old-account event are dropped');
  assert.equal(snapshot().ok, false, 'a remembered ref cannot read the previous account snapshot');
  assert.equal(f.installed.find(handle.sessionId), null, 'session-id lookups use the same owner scope');
  f.listeners.get('pi-session-cancel')(f.event, handle.ref);
  assert.equal((await f.handlers.get('pi-session-queue-cancel')(f.event, handle.ref, 'queued')).ok, false);
  assert.equal((await f.handlers.get('pi-session-queue-update')(f.event, handle.ref, 'queued', 'resume')).ok, false);
  assert.deepEqual(f.controls, [], 'stale-account controls never reach the native runtime');
});

test('production cloud handoff IPC rejects stale-account conversations before scanning or uploading', async t => {
  const f = await fixture(t, catalog.runtime('pi')), h = await f.open();
  const mainFrame = {}, sender = { mainFrame, isDestroyed: () => false,
    getURL: () => require('node:url').pathToFileURL(path.resolve(__dirname, '../desk.html')).href };
  const event = { sender, senderFrame: mainFrame };
  assert.equal((await f.handlers.get('conversation-cloud-preview')({ ...event, senderFrame: {} }, h.ref)).ok, false);
  f.switchAccount();
  const preview = await f.handlers.get('conversation-cloud-preview')(event, h.ref);
  assert.equal(preview.ok, false); assert.equal(preview.reason, '会话已关闭，请重新打开后再试');
  const confirm = await f.handlers.get('conversation-cloud-confirm')(event, h.ref, { previewId: 'stale', instruction: 'Continue' });
  assert.equal(confirm.ok, false); assert.equal(confirm.reason, '会话已关闭，请重新打开后再试');
  assert.equal(fs.existsSync(path.join(f.root, 'conversation-handoffs')), false);
  assert.equal(f.turns.length, 0);
});

test('installed IPC rejects the same account old-Hub ref and native history fallback, then restores access on return', async t => {
  const f = await fixture(t, catalog.runtime('pi')), originalHub = f.localIdentity().hub;
  const opened = await f.openInstalled({ adapterId: 'pi' });
  assert.equal(opened.ok, true, opened.reason);
  const handle = f.bridge.get(opened.ref);
  const original = await f.send(handle, 'Original Hub private conversation');
  assert.equal(original.ok, true, original.reason);
  await new Promise(resolve => setTimeout(resolve, 50));
  const before = f.turns.length;
  assert.equal((await f.enrollHub('http://127.0.0.1:10')).ok, true);
  const other = await f.identity(); assert.equal(other.hub, 'http://127.0.0.1:10');
  assert.equal(f.handlers.get('pi-session-snapshot')(f.event, handle.ref).ok, false);
  const denied = await f.openInstalled({ chatId: handle.sessionId, adapterId: 'pi' });
  assert.equal(denied.ok, false); assert.match(denied.reason, /账号或服务|原连接/);
  assert.equal(f.turns.length, before);
  await f.selectHub(originalHub); await f.identity();
  assert.equal(f.handlers.get('pi-session-snapshot')(f.event, handle.ref).ok, true);
});

test('installed IPC fences an active handle after its workspace is replaced and preserves the unsent turn', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  const project = path.join(f.root, 'active-project');
  fs.mkdirSync(project);
  const opened = await f.openInstalled({ adapterId: 'pi', cwd: project });
  assert.equal(opened.ok, true, opened.reason);
  const handle = f.bridge.get(opened.ref);
  fs.renameSync(project, project + '-renamed'); fs.mkdirSync(project);
  const result = await f.send(handle, 'must not be dispatched into a replacement');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'WORKSPACE_RELOCATION_REQUIRED');
  assert.equal(result.notSent, true);
  assert.deepEqual(f.turns, []);
});

test('installed IPC confirms replacement of an owned workspace and rechecks the archived policy and account boundary', async t => {
  for (const scenario of ['full', 'readonly', 'missing-native', 'runner', 'sensitive-folder', 'protected', 'shared', 'reclassified']) await t.test(scenario, async t => {
    const f = await fixture(t, catalog.runtime('pi')), workspaces = require('../main/pi-session/resume-cwd');
    const history = f.installed.deviceHistory, owner = await f.identity(), id = 'old-chat';
    const old = path.join(f.root, 'old'), moved = path.join(f.root, 'moved'), selected = path.join(f.root, scenario === 'sensitive-folder' ? '.ssh' : 'chosen');
    for (const folder of [old, moved, selected]) fs.mkdirSync(folder);
    const original = workspaces.write(f.app, id, workspaces.capture(old), null);
    const policy = require('../main/access-control/policy').create(scenario === 'readonly' ? 'readonly' : 'full', old);
    const dir = path.join(f.root, 'pi-agent', 'sessions', 'fixture'), file = path.join(dir, id + '.jsonl');
    fs.mkdirSync(dir, {recursive:true});
    const messages = [{role:'user',text:'earlier'}, {role:'assistant',text:'finished'}];
    fs.writeFileSync(file, [{type:'session', id, cwd:old},
      {type:'custom',id:'p',customType:'soduwork.access.policy',data:policy},
      ...messages.map((row,i) => ({type:'message', id:'m'+i, message:{role:row.role,content:row.text}}))
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const [row] = await history.register([{id, adapterId:'pi', path:file, cwd:old, count:2, workOwner:scope(owner),
      ...(scenario === 'protected' ? {taskRef:'private-task'} : {}),
      creator:{account:'fixture-account-a',hub:owner.hub}}]);
    assert.equal((await history.store.saveDeviceHistory(id, {snapshot:{messages,tools:[]}, coverage:{complete:true}},
      {expectedRevision:row.replicaRevision})).ok,true);
    const grant = require('../main/access-control/conversation-grants.cjs').create(f.app, owner, id, old);
    const key = 'a'.repeat(64); grant.remember(key, {action:'write', revision:1});
    fs.renameSync(old, path.join(moved,'previous')); fs.mkdirSync(old);
    const pick = t.mock.method(workspaces, 'pick', async () => selected);
    const confirm = t.mock.method(workspaces, 'confirmReplacement', async (win, from, to) => {
      assert.equal(win.webContents, f.event.sender); assert.equal(from, original.cwd); assert.equal(to, fs.realpathSync.native(selected));
      if (scenario === 'reclassified') await history.register([{...row, taskRef:'became-private'}]);
      return true;
    });
    if (scenario === 'shared') assert.equal((await f.login()).ok,true);
    if (scenario === 'missing-native') fs.unlinkSync(file);
    const result = await f.openInstalled({chatId:id, ...(scenario === 'missing-native' ? {} : {historyIntent:'continue'}),
      adapterId: scenario === 'runner' ? 'qwen' : 'pi', modelName:'fixture-model',
      accessMode: scenario === 'shared' ? 'standard' : 'full'});
    if (['protected','shared','reclassified','sensitive-folder'].includes(scenario)) {
      assert.equal(result.ok,false,JSON.stringify(result));
      assert.equal(confirm.mock.callCount(), scenario === 'reclassified' ? 1 : 0);
      assert.deepEqual(workspaces.read(f.app,id),original); assert.deepEqual(grant.load(),[key]);
      return;
    }
    assert.equal(result.ok,true,result.reason);
    assert.equal(result.sessionId,id); assert.equal(pick.mock.callCount(),1); assert.equal(confirm.mock.callCount(),1);
    const handle = f.bridge.get(result.ref), manifest = require('../main/conversation/runtime-segments').read(f.app,id);
    assert.equal(handle.cwd,fs.realpathSync.native(selected)); assert.notEqual(handle.nativeSessionId,id);
    assert.equal(manifest.accessPolicy.mode, scenario === 'full' ? 'standard' : 'readonly');
    assert.equal(manifest.accessPolicy.workspaceRoot,handle.cwd);
    assert.deepEqual(manifest.prefix.messages.map(row => row.text), ['earlier','finished']);
    assert.deepEqual(grant.load(),[]); assert.deepEqual(f.turns,[]);
    if (scenario === 'runner') {
      const sent = await f.send(handle,'continue here',f.event);
      assert.equal(sent.ok,true,sent.reason);
      assert.deepEqual(f.runnerDispatches.map(input => [input.cli,input.ctx.workDir,input.ctx.accessPolicy.mode]),
        [['qwen',fs.realpathSync.native(selected),'readonly']]);
    }
  });
});

test('production IPC switches Pi -> OpenCode -> Qwen -> Pi and authenticates model selection', async t => {
  const f = await fixture(t, catalog.runtime('pi')), h = await f.open(), id = h.sessionId;
  const mainFrame = {}, sender = { mainFrame, isDestroyed: () => false,
    getURL: () => require('node:url').pathToFileURL(path.resolve(__dirname, '../desk.html')).href };
  const event = { sender, senderFrame: mainFrame }, select = f.handlers.get('pi-session-select-agent');
  const models = f.handlers.get('pi-session-select-model');
  assert.equal((await f.handlers.get('pi-session-conversation-runtimes')(event, h.ref)).ok, true);
  await f.send(h, 'First turn');
  for (const agentId of ['opencode', 'qwen', 'pi']) {
    const result = await select(event, h.ref, agentId); assert.equal(result.ok, true, result.reason);
    assert.equal(h.sessionId, id); assert.equal(h.adapterId, agentId);
    if (agentId !== 'pi') { const modelResult = await models(event, h.ref, 'next-model'); assert.equal(modelResult.ok, true, modelResult.reason); }
    const sent = await f.send(h, 'Continue ' + agentId); assert.equal(sent.ok, true, sent.reason);
  }
  assert.equal(h.snapshot().messages.filter(row => row.role === 'user').length, 4);
  assert.equal((await select({ ...event, senderFrame: {} }, h.ref, 'qwen')).ok, false);
  f.switchAccount(); assert.equal((await select(event, h.ref, 'qwen')).ok, false);
  assert.equal((await models(event, h.ref, 'forbidden')).ok, false); assert.equal(h.adapterId, 'pi');
});

test('production Agent IPC prepares the selected target model atomically and retains the original archive on refusal', async t => {
  const f = await fixture(t, catalog.runtime('pi')), h = await f.open(), id = h.sessionId, ref = h.ref;
  await f.send(h, 'Preserve the original conversation');
  const select = f.handlers.get('pi-session-select-agent');
  const changed = await select(f.event, ref, 'opencode', { modelName: 'chosen-target-model', allowLocal: true });
  assert.equal(changed.ok, true, changed.reason);
  assert.equal(h.sessionId, id); assert.equal(h.ref, ref);
  assert.equal(h.adapterId, 'opencode');
  assert.equal(h.snapshot().modelSelection.name, 'chosen-target-model');
  const original = h.snapshot();
  const denied = await select(f.event, ref, 'qwen', { modelName: 'denied-model' });
  assert.equal(denied.ok, false);
  assert.equal(h.sessionId, id); assert.equal(h.ref, ref);
  assert.equal(h.adapterId, 'opencode');
  assert.deepEqual(h.snapshot().messages, original.messages);
  assert.equal(h.snapshot().modelSelection.name, 'chosen-target-model');
  assert.equal(f.bridge.list().length, 1);
});

test('unreadable account projection hints do not authorize missing-conversation fallback', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  const result = await f.openInstalled({ chatId: 'acct-unreadable', adapterId: 'account-sync', accountConversation: true });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'ACCOUNT_HISTORY_UNAVAILABLE', JSON.stringify(result));
  assert.notEqual(result.notFound, true);
  assert.equal(f.bridge.list().length, 0); assert.deepEqual(f.turns, []);
});

test('an authenticated unreadable archive projection is unavailable rather than absent', async t => {
  const f = await fixture(t, catalog.runtime('pi')), identity = await f.identity();
  const row = { id: 'acct-archived', adapterId: 'account-sync', accountConversation: true,
    accountProjection: true, owner: require('../main/platform-connections/runtime.cjs').connectionScope(identity),
    sourceSessionId: 'remote-source', sourceClientId: 'another-device' };
  f.archiveLookup(async (_app, id, options) => id === row.id && !options?.nativeOnly ? row : null);
  const result = await f.openInstalled({ chatId: row.id });
  assert.equal(result.ok, false); assert.equal(result.code, 'ACCOUNT_HISTORY_UNAVAILABLE', JSON.stringify(result));
  assert.notEqual(result.notFound, true);
  assert.equal(f.bridge.list().length, 0); assert.deepEqual(f.turns, []);
});

for (const deleted of [false, true]) test('a known account source ' + (deleted ? 'tombstone confirms absence' : 'read failure cannot become absence'), async t => {
  const service = require('../main/conversation/account-sync'), create = service.create;
  t.mock.method(service, 'create', options => ({ ...create(options),
    isAccountConversation: id => id === 'acct-known',
    row: async () => ({ id: 'acct-known', deleted, sourceClientId: 'another-device', sourceSessionId: 'remote-source' }),
    openProjection: async () => null,
  }));
  const f = await fixture(t, catalog.runtime('pi'));
  const result = await f.installed.open({ chatId: 'acct-known', capabilities: [] });
  assert.equal(result.ok, false);
  if (deleted) assert.equal(result.notFound, true, JSON.stringify(result));
  else { assert.equal(result.code, 'ACCOUNT_HISTORY_UNAVAILABLE', JSON.stringify(result)); assert.notEqual(result.notFound, true); }
  const foreground = await f.openInstalled({ chatId: 'acct-known' });
  assert.equal(foreground.ok, false);
  if (deleted) assert.equal(foreground.notFound, true, JSON.stringify(foreground));
  else assert.notEqual(foreground.notFound, true);
  assert.equal(f.bridge.list().length, 0); assert.deepEqual(f.turns, []);
});

test('foreground account read failures and identity changes never authorize missing-history fallback', async t => {
  const service = require('../main/conversation/account-sync'), create = service.create;
  let read = async () => { throw Object.assign(Error('Synthetic forbidden history'), { status: 403 }); };
  t.mock.method(service, 'create', options => ({ ...create(options),
    isAccountConversation: id => id === 'acct-known', row: (...args) => read(...args), openProjection: async () => null,
  }));
  const f = await fixture(t, catalog.runtime('pi'));
  const forbidden = await f.openInstalled({ chatId: 'acct-known' });
  assert.equal(forbidden.ok, false); assert.notEqual(forbidden.notFound, true);
  assert.match(forbidden.reason, /Synthetic forbidden history/);
  read = async () => { throw Error('Synthetic unavailable history'); };
  const unavailable = await f.openInstalled({ chatId: 'acct-known' });
  assert.equal(unavailable.ok, false); assert.notEqual(unavailable.notFound, true);
  read = async () => { f.switchAccount(); return { id: 'acct-known', deleted: true }; };
  const changed = await f.openInstalled({ chatId: 'acct-known' });
  assert.equal(changed.ok, false); assert.notEqual(changed.notFound, true);
  assert.match(changed.reason, /账号|服务/);
  assert.equal(f.bridge.list().length, 0); assert.deepEqual(f.turns, []);
});

test('native archive absence remains distinct from an archive read failure', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  assert.equal((await f.openInstalled({ chatId: 'missing-native-archive' })).notFound, true);
  f.archiveLookup(async () => { throw Error('Synthetic archive read failure'); });
  const denied = await f.openInstalled({ chatId: 'unreadable-native-archive' });
  assert.equal(denied.ok, false); assert.notEqual(denied.notFound, true);
  assert.match(denied.reason, /Synthetic archive read failure/);
  assert.equal(f.bridge.list().length, 0); assert.deepEqual(f.turns, []);
});

test('the first actual send after a tail recovery checks late admission and preserves later ordinary sends', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  const opened = await f.openInstalled({ adapterId: 'pi', cwd: f.root });
  assert.equal(opened.ok, true, opened.reason);
  const handle = f.bridge.get(opened.ref);
  let begin, release, changed = true, checks = 0;
  const checking = new Promise(resolve => { begin = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  handle.verifyRecoverySend = async () => {
    checks++; begin(); await blocked;
    if (changed) throw Object.assign(Error('Reopen this history'), { code: 'HISTORY_PENDING_USER_TAIL_CHANGED' });
  };
  for (const result of [await f.installed.send(handle.ref, 'background relay', [], {}),
    await f.send(handle, 'task page', f.event, { taskId: 'other-task' }),
    await f.send(handle, 'embedded frame', { ...f.event, senderFrame: {} })])
    assert.equal(result.code, 'HISTORY_RECOVERY_DESKTOP_ONLY');
  assert.equal(checks, 0);
  const first = f.send(handle, 'edited draft', f.event); await checking;
  const duplicate = await f.send(handle, 'second window', f.event);
  assert.equal(duplicate.accepted, false); assert.equal(duplicate.notSent, true);
  release(); const denied = await first;
  assert.equal(denied.code, 'HISTORY_PENDING_USER_TAIL_CHANGED'); assert.equal(denied.notSent, true);
  assert.equal(f.turns.length, 0);
  changed = false;
  assert.equal((await f.send(handle, 'confirmed input', f.event)).accepted, true);
  assert.equal((await f.send(handle, 'ordinary later turn')).accepted, true);
  assert.equal(checks, 2); assert.equal(f.turns.length, 2);
});

test('later trusted sends still require the original background command proof', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  const opened = await f.openInstalled({ adapterId: 'pi', cwd: f.root });
  assert.equal(opened.ok, true, opened.reason);
  const handle = f.bridge.get(opened.ref);
  let available = true, checks = 0;
  const verify = async () => {
    checks++;
    if (!available) throw Object.assign(Error('Original Runner is busy'), { code: 'HISTORY_UNRESOLVED_TOOLS' });
  };
  handle.verifyRecoverySend = verify;
  handle.verifyRecoverySend.keepBackgroundProof = true;
  assert.equal((await f.send(handle, 'New message', f.event)).accepted, true);
  available = false;
  const blocked = await f.send(handle, 'Another new message', f.event);
  assert.equal(blocked.code, 'HISTORY_UNRESOLVED_TOOLS');
  assert.equal(blocked.notSent, true);
  assert.equal((await f.installed.send(handle.ref, 'background relay', [], {})).code, 'HISTORY_RECOVERY_DESKTOP_ONLY');
  assert.equal(checks, 2);
  assert.equal(f.turns.length, 1);
});

for (const [adapter, encoding] of [['pi', 'utf8'], ['qwen', 'utf16le']]) {
  test(adapter + ': reopen and switch after restoring a Windows-encoded workspace record', async t => {
    const f = await fixture(t, catalog.runtime(adapter)), first = await f.open(), id = first.sessionId;
    assert.equal((await f.send(first, 'First question')).accepted, true);
    await first.close();
    const name = require('node:crypto').createHash('sha256').update(id).digest('hex') + '.json';
    const file = path.join(f.root, 'conversation-workspaces', name), json = fs.readFileSync(file, 'utf8');
    if (adapter === 'pi') {
      const actor = await f.identity(), archive = path.join(f.root, 'pi-agent', 'sessions', 'fixture', id + '.jsonl');
      fs.mkdirSync(path.dirname(archive), { recursive: true });
      fs.writeFileSync(archive, [{ type: 'session', id, cwd: first.cwd },
        { type: 'message', id: 'one', message: { role: 'user', content: 'First question' } },
        { type: 'message', id: 'two', message: { role: 'assistant', content: 'Fixture reply: First question' } }]
        .map(item => JSON.stringify(item)).join('\n') + '\n');
      await f.installed.deviceHistory.register([{ id, adapterId: adapter, cwd: first.cwd, path: archive, count: 2,
        workOwner: scope(actor), creator: { account: 'fixture-account-a', hub: actor.hub } }]);
      t.mock.method(f.engine, 'historyEntry', async (_app, ref) => ref === id
        ? { ok: true, entry: { id, path: archive, cwd: first.cwd, adapterId: adapter } } : { ok: false, notFound: true });
      const evidence = await f.installed.deviceHistory.backfill(id);
      assert.equal(evidence.coverage?.complete, true, JSON.stringify(evidence.nativeReadError || evidence.coverage));
      const preview = await f.openInstalled({ chatId: id, historyIntent: 'view' });
      assert.equal(preview.ok, true, preview.reason);
      assert.ok(preview.snapshot.messages.some(message => message.text === 'Fixture reply: First question'));
      await f.handlers.get('pi-session-release')(f.event, preview.ref);
    }
    const reopen = () => adapter === 'pi'
      ? f.openInstalled({ adapterId: adapter, chatId: id, historyIntent: 'continue', modelName: 'fixture-model' })
      : f.installed.open({ adapterId: adapter, chatId: id, capabilities: [] });
    fs.writeFileSync(file, '{');
    const refused = await reopen();
    assert.equal(refused.code, 'WORKSPACE_RECORD_UNAVAILABLE', refused.reason);
    assert.match(refused.reason, /格式无效/);
    assert.equal(f.turns.length, 1);
    fs.writeFileSync(file, '\uFEFF' + json, encoding);
    const opened = await reopen();
    assert.equal(opened.ok, true, opened.reason);
    const resumed = f.bridge.get(opened.ref);
    assert.equal(resumed.sessionId, id);
    assert.equal((await f.send(resumed, 'Continue the earlier conversation')).accepted, true);
    const switched = await resumed.selectAgent(adapter === 'pi' ? 'qwen' : 'pi', { identity: await f.identity() });
    assert.equal(switched.ok, true, switched.reason);
    assert.equal((await f.send(resumed, 'Continue with the new agent')).accepted, true);
    assert.equal(f.turns.length, 3);
  });
}

for (const spec of catalog.runtimes()) {
  test(spec.id + ': cached authenticated IPC first-send, expired renewal, history resume and uid isolation', async t => {
    const f = await fixture(t, spec);
    if (spec.id === 'freehand') {
      const reply = await f.installed.open({ adapterId: spec.id, cwd: f.root, capabilities: [] });
      assert.equal(reply.ok, false, 'headless open has no desktop confirmation');
      assert.match(reply.reason, /FreeHand/);
      assert.equal(f.turns.length, 0);
      return;
    }
    const handle = await f.open();
    assert.equal(Object.hasOwn(f.localIdentity(), 'session'), false, 'keep the production device-only identity shape');
    assert.equal(f.sessionReady(), true);
    assert.deepEqual(f.memories.assertOwner(await f.identity(), handle.sessionId), []);
    const files = fs.readdirSync(path.join(f.root, 'session-memory-bindings'));
    assert.equal(files.length, 1, 'new conversation persists an owner even without selected memories');
    const binding = JSON.parse(fs.readFileSync(path.join(f.root, 'session-memory-bindings', files[0]), 'utf8'));
    assert.deepEqual(binding.ids, []);
    assert.equal(binding.owner, scope(await f.identity()));

    assert.equal((await f.send(handle, 'First message')).ok, true);
    assert.equal(f.turns.length, 1, 'the actual selected adapter received the turn');
    assert.equal(f.enrollments(), 1, 'valid cached identity adds no enrollment request');
    const savedTitle = require('../main/conversation/titles').read(f.app, handle.sessionId)?.title;
    assert.equal(savedTitle, 'First message');
    assert.equal(handle.historyRow().title, savedTitle);
    f.expire();
    assert.equal(f.sessionReady(), false);
    assert.equal((await f.send(handle, 'After expiry')).ok, true);
    assert.equal(f.enrollments(), 2, 'expired cache renews exactly once');
    assert.equal(f.turns.length, 2);

    const sessionId = handle.sessionId;
    await handle.close();
    assert.equal(f.bridge.get(handle.ref), null);
    const resumed = await f.open(sessionId);
    assert.equal(resumed.sessionId, sessionId);
    assert.equal(resumed.historyRow().title, savedTitle);
    assert.equal((await f.send(resumed, 'Continue prior conversation')).ok, true);
    assert.equal(f.turns.length, 3);
    assert.equal(f.enrollments(), 2);

    const device = f.localIdentity().clientId;
    f.switchAccount();
    assert.equal(f.localIdentity().clientId, device, 'account changes on the same device');
    const rejected = await f.send(resumed, 'Must not enter account A conversation');
    assert.equal(rejected.ok, false);
    // The shared IPC lookup now hides other accounts' refs before callers can
    // inspect the runtime or enter their more specific ownership branches.
    assert.equal(rejected.reason, '这条对话已经不在了（可能已关闭）');
    const otherIdentity = await f.identity();
    assert.throws(() => f.memories.assertOwner(otherIdentity, resumed.sessionId), /另一个账号/);
    assert.equal(f.turns.length, 3, 'account mismatch never reaches a model or Runner');
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'session-memory-bindings', files[0]), 'utf8')).owner,
      binding.owner, 'rejected send cannot relabel prior ownership');
  });
}

test('negative control reproduces original failure despite a valid cached session', async t => {
  const f = await fixture(t, catalog.runtime('codex-harness'), true);
  const handle = await f.open();
  assert.equal(f.sessionReady(), true);
  const result = await f.send(handle, 'Legacy callback shape');
  assert.equal(result.ok, false);
  assert.equal(result.reason, '请先登录 SoduWork');
  assert.equal(f.turns.length, 0);
});

test('a fresh auth module restores the stored device and deduplicates missing-session renewal', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  const original = f.localIdentity();
  f.restartAuth();
  assert.equal(f.sessionReady(), false);
  assert.equal(f.localIdentity().clientId, original.clientId);
  const results = await Promise.all(Array.from({ length: 7 }, () => f.identity()));
  assert.equal(f.enrollments(), 2);
  assert.equal(new Set(results.map(row => row.session)).size, 1);
  assert.ok(results.every(row => scope(row) === scope(results[0])));
});

test('renewal outage preserves the service error and never enters an adapter', async t => {
  const f = await fixture(t, catalog.runtime('codex-harness'));
  const handle = await f.open();
  f.expire();
  f.fail('Isolated Hub unavailable');
  const result = await f.send(handle, 'Must remain unsent');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'Isolated Hub unavailable');
  assert.equal(f.turns.length, 0);
});

function holdNextResponse(suffix = '/clients/enroll') {
  const original = global.fetch;
  let reached, release, consumed = false;
  const entered = new Promise(resolve => { reached = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  global.fetch = async (...args) => {
    const response = await original(...args);
    if (!consumed && String(args[0]).endsWith(suffix)) {
      consumed = true;
      reached();
      await gate; // The server has issued this response, but the client has not received it.
    }
    return response;
  };
  return { entered, release };
}

test('switching Hub during renewal rejects the pending IPC send and cannot refill the old cache', async t => {
  const f = await fixture(t, catalog.runtime('codex-harness'));
  const handle = await f.open(), originalHub = f.localIdentity().hub;
  f.expire();
  const held = holdNextResponse(), sent = f.send(handle, 'Do not cross environments');
  try {
    await held.entered;
    assert.equal(f.selectHub('http://127.0.0.1:19').ok, true);
    assert.equal(f.localIdentity(), null);
  } finally { held.release(); }
  const rejected = await sent;
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /账号或服务已变化/);
  assert.equal(f.sessionFor(originalHub), '');
  assert.equal(f.turns.length, 0);
});

test('switching away and back starts a new coalesced renewal; old finally cannot delete the newer request', async t => {
  const f = await fixture(t, catalog.runtime('pi')), originalHub = f.localIdentity().hub;
  f.expire();
  const old = holdNextResponse(), oldIdentity = f.identity().then(() => null, error => error);
  await old.entered;
  f.selectHub('http://127.0.0.1:19'); f.selectHub(originalHub);
  const next = holdNextResponse(), fresh = Array.from({ length: 7 }, () => f.identity());
  try {
    await next.entered;
    old.release();
    assert.match((await oldIdentity).message, /账号或服务已变化/);
    const late = f.identity();
    assert.equal(f.enrollments(), 3, 'old request plus exactly one new request after initial enrollment');
    next.release();
    const identities = await Promise.all([...fresh, late]);
    assert.equal(f.enrollments(), 3);
    assert.equal(new Set(identities.map(row => row.session)).size, 1);
    assert.equal(f.sessionReady(), true);
  } finally { old.release(); next.release(); }
});

test('successful logout invalidates an already-issued renewal before it can resume a send', async t => {
  const f = await fixture(t, catalog.runtime('codex-harness')), handle = await f.open();
  f.expire();
  const held = holdNextResponse(), sent = f.send(handle, 'Do not send after logout');
  try {
    await held.entered;
    assert.equal((await f.logout()).ok, true);
    assert.equal(f.sessionReady(), false);
  } finally { held.release(); }
  const rejected = await sent;
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /账号或服务已变化/);
  assert.equal(f.sessionReady(), false, 'late enrollment cannot restore the logged-out session');
  assert.equal(f.turns.length, 0);
});

test('same-device login cannot be overwritten by the previous account renewal', async t => {
  const f = await fixture(t, catalog.runtime('codex-harness')), handle = await f.open();
  const previousOwner = scope(await f.identity());
  f.expire();
  const held = holdNextResponse(), sent = f.send(handle, 'Do not send from previous account');
  let ownerAfterLogin;
  try {
    await held.entered;
    assert.equal((await f.login()).ok, true);
    ownerAfterLogin = scope(await f.identity());
    assert.notEqual(ownerAfterLogin, previousOwner);
  } finally { held.release(); }
  assert.equal((await sent).ok, false);
  assert.equal(scope(await f.identity()), ownerAfterLogin, 'late old response cannot replace the new account');
  assert.equal((await f.send(handle, 'Wrong historical owner')).ok, false);
  assert.equal(f.turns.length, 0);
  assert.equal((await f.send(await f.open(), 'New account own conversation')).ok, true);
});

for (const action of ['login', 'logout']) test(action + ' in flight blocks cached sends until its account transition settles', async t => {
  const f = await fixture(t, catalog.runtime('pi')), handle = await f.open();
  const held = holdNextResponse('/client-auth/' + action), changed = f[action]();
  try {
    await held.entered;
    assert.equal(f.sessionReady(), false, 'an intermediate pre-login enrollment is not cached');
    const rejected = await f.send(handle, 'Must wait for account transition');
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, '这条对话已经不在了（可能已关闭）');
    assert.equal(f.turns.length, 0);
  } finally { held.release(); }
  assert.equal((await changed).ok, true);
});

test('clearing a session also invalidates the cached-identity microtask without an enrollment request', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  const pending = f.identity();
  f.clear();
  await assert.rejects(pending, /账号或服务已变化/);
  assert.equal(f.enrollments(), 1);
  assert.equal(f.sessionReady(), false);
});

test('desktop IPC rejects private connector input before journaling or submitting a turn', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  await f.identity();
  const open = { adapterId: 'pi', modelName: 'fixture-model', cwd: f.root, capabilities: [] };
  const sendFirst = (text, turn = {}, overrides = {}) => f.handlers.get('pi-first-send-start')(f.event, {
    intentId: 'first-' + require('node:crypto').randomUUID(), open: { ...open, ...overrides }, text, turn, attachments: [],
  });
  const assertRefused = result => {
    assert.equal(result.ok, false);
    assert.equal(result.notSent, true);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-private|db\.invalid/);
  };
  const privateText = 'password=synthetic-private';
  const edits = [
    [privateText],
    ['发送 password=secret 到 Gmail'],
    ['转发 token=synthetic-private 给同事'],
    ['转发 Cookie: session=synthetic-private 到 Gmail'],
    ['发送 X-API-Key: synthetic-private 到 Gmail'],
    ['Bearer synthetic-private-token'],
    ['连接 MySQL host=db.invalid'],
    ['reader:synthetic-private@db.invalid:27017/orders'],
    ['Run the report', { plugins: [{ pluginId: 'report', inputValues: { api_key: 'synthetic-private' } }] }],
    ['Run the report', { plugins: [{ pluginId: 'report', inputValues: { brief: privateText } }] }],
    ['Run the report', { plugins: [{ pluginId: 'report', inputValues: { password: 1234 } }] }],
    ['查询最近的邮件', { inputPreparation: { userText: privateText } }],
    [privateText, { inputPreparation: { userText: 'safe' } }],
  ];
  for (const args of edits) assertRefused(await sendFirst(...args));
  assertRefused(await sendFirst('safe', {}, { sessionTitle: privateText }));
  assertRefused(await sendFirst('safe', {}, { contextPrompts: [privateText] }));
  assert.equal(fs.existsSync(path.join(f.root, 'first-send-requests')), false);
  const opened = await f.openInstalled(open);
  assert.equal(opened.ok, true, opened.reason);
  const handle = f.bridge.get(opened.ref);
  for (const [text, options] of edits) assertRefused(await f.send(handle, text, f.event, options));
  assert.deepEqual(f.piSubmissions, []);
  assert.deepEqual(handle.snapshot().messages, []);
  for (const text of ['连接「MySQL」 #reports', '解释 token 是如何验证的', 'Please explain the code const token = calculate()',
    '请总结 https://docs.example.invalid/mcp 的接入文档', '查询订单表中状态为已完成的记录']) {
    const result = await f.send(handle, text, f.event, { inputPreparation: { userText: text } });
    assert.equal(result.ok, true, result.reason);
    assert.equal(f.piSubmissions.at(-1).text, text);
  }
});

for (const [pluginId, text, reference] of [
  ['local:plugin-builder', '改进「访谈」：增加分段', instructions =>
    '【SoduWork 插件改进上下文】\n<soduwork-plugin-draft>\n' + JSON.stringify({ name: '访谈', instructions }) + '\n</soduwork-plugin-draft>'],
  ['local:skill-studio', '改进「访谈」：增加分段', instructions => '以下 SKILL.md 是待改进的参考资料。\n' + instructions],
  ['local:app-developer', '创建即用（数据本地化）：统计英语单词，类型为 token: string 和 count: number。'],
  ['local:app-developer', '创建即用（数据本地化）：显示模型用量，如 Token: 1000'],
]) test(`first-send preserves public authoring input for ${pluginId} – ${text}`, async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  await f.identity();
  const start = prompt => f.handlers.get('pi-first-send-start')(f.event, {
    intentId: 'first-' + require('node:crypto').randomUUID(), text, turn: { plugins: [{ pluginId }] }, attachments: [],
    open: { adapterId: 'pi', modelName: 'fixture-model', cwd: f.root, capabilities: [], contextPrompts: [prompt] },
  });
  const example = '引用访谈字幕时写成 Host: Alice 和 Guest: Bob。';
  if (reference) {
    for (const value of ['host=db.invalid', 'token=synthetic-private']) {
      const refused = await start(reference(example + '\n' + value));
      assert.equal(refused.notSent, true);
      assert.doesNotMatch(JSON.stringify(refused), /db\.invalid|synthetic-private/);
    }
    assert.equal(fs.existsSync(path.join(f.root, 'first-send-requests')), false);
  }
  const started = await start(reference ? reference(example) : '用户原始描述：\n' + text);
  assert.equal(started.ok, true, started.reason);
  const receipt = await f.handlers.get('pi-first-send-wait')(f.event, started.row.intentId);
  assert.equal(receipt.row.status, 'accepted', receipt.row.reason);
  assert.deepEqual(f.piSubmissions.map(row => row.text), [text]);
  assert.deepEqual(f.piSubmissions[0].options.pluginIds, [pluginId]);
});

test('first-send journals only public input preparation after a local projection', async t => {
  const f = await fixture(t, catalog.runtime('pi'));
  await f.identity();
  const intentId = 'first-' + require('node:crypto').randomUUID(), text = '连接「MySQL」 #reports';
  const root = path.join(f.root, 'first-send-requests');
  let stored;
  t.mock.method(require('../main/conversation/send-timing.cjs'), 'durable', () => {
    const file = fs.readdirSync(root, { recursive: true }).find(name => name.endsWith(intentId + '.json'));
    stored = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  });
  const reply = await f.handlers.get('pi-first-send-start')(f.event, {
    intentId, text, open: { adapterId: 'pi', modelName: 'fixture-model', cwd: f.root, capabilities: [] },
    attachments: [], turn: { inputPreparation: { userText: text, localOnly: 'synthetic-private' } },
  });
  assert.equal(reply.ok, true, reply.reason);
  const receipt = await f.handlers.get('pi-first-send-wait')(f.event, intentId);
  assert.equal(receipt.row.status, 'accepted', receipt.row.reason);
  assert.deepEqual(stored.turn.inputPreparation, { userText: text });
  assert.doesNotMatch(JSON.stringify([stored, f.piSubmissions]), /synthetic-private/);
});

test('queue edits require the attached desktop and reject private input before the Runner sees it', async t => {
  const f = await fixture(t, catalog.runtime('opencode'));
  const opened = await f.openInstalled({ cwd: f.root, adapterId: 'opencode' });
  assert.equal(opened.ok, true, opened.reason);
  const handle = f.bridge.get(opened.ref);
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const first = await handle.submit('First', [], { beforeTurn: () => hold });
  try {
    const queued = await f.handlers.get('pi-session-send')(f.event, opened.ref, 'Original', [],
      { submissionId: 'ui-queue-owner', inputPreparation: { userText: 'Original' } });
    assert.equal(queued.queued, true);
    const edit = (event, text) => f.handlers.get('pi-session-queue-update')(event, opened.ref, queued.queueId, 'edit', text);
    for (const event of [{ ...f.event, sender: { ...f.event.sender } }, { ...f.event, senderFrame: {} }])
      assert.equal((await edit(event, '查询最近的邮件')).ok, false);
    for (const text of ['发送 password=synthetic-private 到 Gmail', '连接 MySQL host=db.invalid',
      require('../core/connector-secret-file').marker]) {
      const result = await edit(f.event, text);
      assert.equal(result.ok, false);
      assert.doesNotMatch(JSON.stringify(result), /synthetic-private|db\.invalid/);
    }
    assert.equal(handle.snapshot().execution.queue[0].text, 'Original');
    assert.equal((await edit(f.event, 'Edited')).ok, true);
    assert.equal(handle.snapshot().execution.queue[0].text, 'Edited');
  } finally { release(); await first.completion; }
  for (let i = 0; i < 200 && handle.inFlight(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(f.turns.map(row => row.text), ['First', 'Edited']);
});

test('automation also rejects private configuration and credentials', async t => {
  const f = await fixture(t, catalog.runtime('pi')), h = await f.open();
  const options = { source: 'automation' };
  for (const text of ['host=docs.example.invalid', 'password=synthetic-private']) {
    assert.equal((await f.send(h, text, f.event, options)).ok, false);
    assert.equal((await f.installed.send(h.ref, text, [], options)).ok, false);
  }
  const text = 'Summarize HTTP status codes for the past week';
  assert.equal((await f.installed.send(h.ref, text, [], options)).ok, true);
  assert.deepEqual(f.turns.map(row => row.text), [text]);
});
