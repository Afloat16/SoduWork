'use strict';

const fs = require('node:fs');
const path = require('node:path');
const catalog = require('../../main/agent-runtime/runtime-catalog');
const { scope } = require('../../main/platform-connections/runtime.cjs');
const { fixture } = require('./conversation-send-auth.cjs');

// Use the installed Pi SDK's real directory layout and lazy first-turn flush.
// Only inference is simulated. IPC and the durable recovery path
// create the manifest and independent transcript exercised on the next open.
async function archivedPiChat(t, { replies, unknownPublication = false } = {}) {
  const f = await fixture(t, catalog.runtime('pi')), owner = await f.identity();
  // The authentication fixture holds its wall clock. Pi UUID timestamps must
  // use the real clock alongside filesystem metadata in this storage test.
  Date.now = () => new Date().getTime();
  const { SessionManager, getDefaultSessionDir } = await import('../../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js');
  const cwd = path.join(f.root, 'project'), agentDir = path.join(f.root, 'pi-agent');
  fs.mkdirSync(cwd);
  const sessions = getDefaultSessionDir(cwd, agentDir);
  const original = SessionManager.create(cwd, sessions);
  const saveMessage = (manager, role, text) => manager.appendMessage({ role, timestamp: Date.now(),
    ...(unknownPublication && role === 'assistant' ? { stopReason: 'stop' } : {}),
    content: role === 'user' ? text : [{ type: 'text', text }] });
  const artifact = path.join(cwd, 'delivery.txt');
  fs.writeFileSync(artifact, 'Delivered exactly once.\n');
  saveMessage(original, 'user', 'Save the delivery.');
  original.appendMessage({ role: 'assistant', timestamp: Date.now(), stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: 'write-delivery', name: 'write', arguments: { path: 'delivery.txt', content: 'Delivered exactly once.\n' } }] });
  original.appendMessage({ role: 'toolResult', timestamp: Date.now(), toolCallId: 'write-delivery', toolName: 'write',
    content: [{ type: 'text', text: 'Saved delivery.txt' }], isError: false });
  if (unknownPublication) original.appendMessage({ role: 'assistant', timestamp: Date.now(), stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: 'publish-once', name: 'bash', arguments: { command: 'publish-fixture-agent' } }] });
  if (replies) {
    for (const message of replies) original.appendMessage({ ...message, timestamp: Date.now() });
  } else saveMessage(original, 'assistant', 'The delivery is ready.');
  const id = original.getSessionId(), file = original.getSessionFile(), archiveBytes = fs.readFileSync(file);
  const originalOpen = f.engine.open, admissions = [];
  t.mock.method(f.engine, 'historyEntry', require('../../main/pi-session/session').historyEntry);
  t.mock.method(f.engine, 'open', async options => {
    const manager = options.resumePath ? SessionManager.open(options.resumePath) : SessionManager.create(cwd, sessions);
    const opened = await originalOpen({ ...options, resumePath: manager.getSessionId() });
    const raw = opened.session, submit = raw.submit.bind(raw), historyRow = raw.historyRow.bind(raw);
    raw.resumeLocation = () => manager.getSessionFile();
    raw.historyRow = () => ({ ...historyRow(), count: manager.getEntries().filter(entry => entry.type === 'message').length });
    raw.submit = (text, ...rest) => {
      const manifestFile = path.join(f.root, 'conversation-runtime-segments',
        require('node:crypto').createHash('sha256').update(id).digest('hex') + '.json');
      const durable = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      admissions.push({ sessionId: durable.active.sessionId, started: durable.active.started });
      saveMessage(manager, 'user', text);
      saveMessage(manager, 'assistant', 'Fixture reply: ' + text);
      return submit(text, ...rest);
    };
    return opened;
  });
  const history = f.installed.deviceHistory, segments = require('../../main/conversation/runtime-segments');
  const row = { id, adapterId: 'pi', cwd, path: file, workOwner: scope(owner),
    count: original.getEntries().filter(entry => entry.type === 'message').length,
    creator: { account: 'fixture-account-a', hub: owner.hub } };
  await history.register([row]);
  const continueChat = () => f.openInstalled({ chatId: id, historyIntent: 'continue', adapterId: 'pi', modelName: 'fixture-model' });
  const openView = () => f.openInstalled({ chatId: id, historyIntent: 'view' });
  const close = async ref => {
    await f.handlers.get('pi-session-release')(f.event, ref);
    await f.bridge.get(ref)?.close();
    await segments.flush(f.app, id);
  };
  return { f, id, file, row, original, archiveBytes, artifact, segments, admissions, continueChat, openView, close };
}

module.exports = { archivedPiChat };
