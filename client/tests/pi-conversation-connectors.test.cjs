'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const modelConfig = require('../main/pi-session/model-config');
const { piProvider } = require('../main/conversation/model-selection');
const connectors = require('../main/conversation-connectors.cjs');
const grants = require('../main/pi-session/plugin-grant');
const { connectionScope } = require('../main/platform-connections/runtime.cjs');
const { identity } = require('./helpers/platform-session-fixture.cjs');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) { for (let i = 0; i < 1000; i++) { if (fn()) return; await pause(5); } throw Error('boundary timeout'); }

test('native Pi ordinary turns use fresh connector scope, hide guidance, survive unavailability and cancel preparation', { timeout: 30000 }, async t => {
  const sdk = await import('../node_modules/@earendil-works/pi-coding-agent/dist/index.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-pi-connectors-'));
  const cwd = path.join(root, 'workspace'), agentDir = path.join(root, 'agent');
  fs.mkdirSync(cwd); fs.mkdirSync(agentDir);
  const app = { getPath: () => root }, requests = [], sessions = [], toolCalls = [];
  let issued = 0, unavailable = false, holdDirectory = false, directoryWaiting = false;
  const granted = [];
  const grantFiles = () => fs.existsSync(grants._grantRoot(app)) ? fs.readdirSync(grants._grantRoot(app)) : [];
  const server = http.createServer((request, response) => {
    let raw = ''; request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw); requests.push(body);
      const lastUser = body.messages.findLast(row => row.role === 'user');
      const prompt = JSON.stringify(lastUser?.content || '');
      const call = prompt.includes('plugin_mcp_list') && body.messages.at(-1).role !== 'tool';
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'probe-' + requests.length,
        type: 'function', function: { name: 'connector_probe', arguments: '{}' } }] }
        : { role: 'assistant', content: 'Fixture complete.' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model: 'fixture',
        choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n');
      response.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model: 'fixture',
        choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } }) + '\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const session of sessions) session.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const model = { id: 'fixture', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    key: 'fixture', contextWindow: 32768 };
  const runtime = await sdk.ModelRuntime.create({ modelsPath: null, authPath: path.join(root, 'auth.json'),
    modelsStorePath: path.join(root, 'models.db') });
  runtime.registerProvider('soduwork', piProvider(model));
  const probe = { name: 'connector_probe', label: 'Fixture connector', description: 'Read-only fixture',
    parameters: { type: 'object', properties: {} },
    async execute() {
      assert.equal(grantFiles().length, 1, 'the actual grant must survive until the tool finishes');
      toolCalls.push(grantFiles()[0]);
      return { content: [{ type: 'text', text: 'Fixture read complete' }], details: {} };
    } };
  t.mock.method(modelConfig, 'prepare', async () => ({ ok: true, agentDir, provider: 'soduwork', model }));
  t.mock.method(require('../main/pi-session/sdk-loader'), 'load', async () => ({ ...sdk,
    ModelRuntime: { create: async () => runtime },
    createAgentSession: args => sdk.createAgentSession({ ...args, tools: ['connector_probe'], customTools: [probe] }) }));
  const resources = require('../main/pi-session/session-resources'), load = resources.sessionResources;
  t.mock.method(resources, 'sessionResources', async (...args) => {
    args[5] = { ...args[5], noExtensions: true };
    return { ...await load(...args), extensionsDeferred: false };
  });
  t.mock.method(require('../main/pi-session/media-artifacts'), 'recover', async () => ({ files: [], errors: [] }));
  const checkpoint = require('../main/conversation/connector-checkpoint.cjs');
  const pendingView = () => checkpoint.project(session, session.snapshot()).pendingUi;
  let directoryReads = 0;
  const resolveConnectors = connectors.resolver({ app, identity: identity(), identityOf: async () => identity(),
    allowed: true, bridgePath: () => '/fixture/mcp.mjs', platformGuidance: async () => '',
    fetchPolicy: async () => ({ ok: true, skills: [{ name: 'mcp-tools' }], enabled: ['mcp-tools'], revoked: [] }),
    interact: checkpoint.create({ app, openingConnection: connectionScope(identity()), identityOf: async () => identity(),
      getHandle: () => session, publish() {} }),
    probe: async () => 'verified',
    catalog: async () => {
      directoryReads++;
      if (holdDirectory) { directoryWaiting = true; return new Promise(() => {}); }
      if (unavailable) throw Error('Private provider diagnostic');
      return { conversationReads: 1, company: [], enabledCompany: [], personal: ['primary', 'secondary'].map(name => ({
        name, id: name, readRevision: 'd'.repeat(64), readAvailable: true, enabled: true, approved: true, templateKey: 'connector-mysql', tags: ['orders', name],
      })) };
    },
    request: async (_owner, body) => {
      granted.push(body.personalMcpServers);
      return { mcpGrant: { ticket: 'private-pi-ticket-' + (++issued), servers: body.personalMcpServers, connectorSelection: body.connectorSelection } };
    },
  });
  const driver = require('../main/pi-session/session');
  let pluginCleanups = 0;
  const opened = await driver.open({ app, identity: {}, cwd, resolveConnectors, ref: 'ordinary-connectors',
    resolvePlugins: async () => ({
      items: [{ pluginId: 'fixed', name: 'Fixed plugin', context: 'Use primary.', capabilities: { mcpServers: ['primary'] } }],
      grant: { servers: ['primary'], guide: 'fixed-grant', cleanup() { pluginCleanups++; } },
    }) });
  assert.equal(opened.ok, true, opened.reason);
  const session = opened.session; sessions.push(session);
  async function send(text, submissionId) {
    const options = { interactiveConnectors: true, submissionId };
    const result = await session.submit(text, [], options).completion; assert.equal(result.ok, true, result.reason);
    await until(() => !session.inFlight()); assert.deepEqual(grantFiles(), []); return result;
  }
  await send('Read the first fixture');
  await send('Read #primary');
  assert.deepEqual(granted, []);
  await send('Read #primary', 'primary-1'); await send('Read #primary again', 'primary-2');
  assert.deepEqual(granted, [['primary'], ['primary']]);
  assert.equal(toolCalls.length, 2); assert.notEqual(toolCalls[0], toolCalls[1]);
  assert.equal(issued, 2); assert.deepEqual(session.snapshot().activePlugins, []);
  assert.doesNotMatch(JSON.stringify(session.snapshot()), /soduwork-conversation-connectors|plugin_mcp_list|private-pi-ticket/);
  assert.deepEqual(session.snapshot().messages.filter(row => row.role === 'user').map(row => row.text),
    ['Read the first fixture', 'Read #primary', 'Read #primary', 'Read #primary again']);
  unavailable = true;
  const previousReads = directoryReads;
  await send('Normal conversation without external data');
  assert.equal(directoryReads, previousReads);
  await send('Read #primary', 'unavailable');
  assert.ok(directoryReads > previousReads);
  assert.equal(toolCalls.length, 2); assert.equal(issued, 2);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /Private provider diagnostic/);
  unavailable = false;
  await send('Read #orders');
  assert.equal(issued, 2);
  assert.match(JSON.stringify(requests.at(-1)), /请先让用户确认/);
  await send('Read #orders #secondary', 'secondary-1');
  assert.equal(issued, 3);
  assert.deepEqual(granted.at(-1), ['secondary']);
  assert.equal(toolCalls.length, 3);
  assert.doesNotMatch(JSON.stringify(session.snapshot()), /请先让用户确认|plugin_mcp_list|private-pi-ticket/);
  const previous = requests.length;
  const conflict = await session.submit('Read #secondary', [], { pluginIds: ['fixed'] }).completion;
  assert.equal(conflict.ok, false);
  assert.match(conflict.reason, /固定绑定/);
  assert.equal(requests.length, previous, 'a conflicting fixed grant must not reach the model');
  assert.equal(pluginCleanups, 1);
  assert.equal(session.inFlight(), false);
  const beforeChoice = requests.length;
  const original = 'Search MySQL for today’s orders';
  const waiting = session.submit(original, [], { clearPluginSelection: true, interactiveConnectors: true, submissionId: 'ui-pick' });
  await until(() => pendingView()?.kind === 'select');
  assert.equal(requests.length, beforeChoice);
  const answer = { requestId: pendingView().requestId, action: 'select', key: '1' };
  assert.equal(checkpoint.answer(session, answer).ok, true);
  assert.equal(checkpoint.answer(session, answer).ok, false);
  assert.ok((await waiting.completion).ok);
  assert.deepEqual(granted.at(-1), ['secondary']);
  assert.equal(session.snapshot().messages.filter(item => item.text === original).length, 1);
  assert.equal(toolCalls.length, 4);
  const cancelRead = session.submit('Read MySQL orders', [], { interactiveConnectors: true, submissionId: 'ui-cancel' });
  await until(() => pendingView()?.kind === 'select');
  checkpoint.answer(session, { requestId: pendingView().requestId, action: 'cancel' });
  assert.equal((await cancelRead.completion).cancelled, true);
  assert.equal(toolCalls.length, 4);
  holdDirectory = true;
  const before = requests.length, pending = session.submit('Read #primary', [], {
    clearPluginSelection: true, interactiveConnectors: true, submissionId: 'cancel-before-model',
  });
  await until(() => directoryWaiting);
  assert.equal(session.inFlight(), true);
  const cancelledAt = Date.now(); session.cancel();
  const result = await pending.completion;
  assert.equal(result.cancelled, true); assert.ok(Date.now() - cancelledAt < 700);
  assert.equal(requests.length, before); assert.deepEqual(grantFiles(), []);
});
