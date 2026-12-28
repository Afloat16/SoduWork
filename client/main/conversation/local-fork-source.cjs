'use strict';

const fs = require('node:fs');
const path = require('node:path');
const catalog = require('../agent-runtime/runtime-catalog');
const segments = require('./runtime-segments');
const access = require('./history-access');
const { conversationTranscriptMessages, piDisplayReply } = require('./conversation-transcript.cjs');
const { cut } = require('./local-fork-text.cjs');
const { digest } = require('./local-fork-store.cjs');

function unavailable() { throw Error('请从本人已完成的本机普通聊天创建分支。'); }

function workspace(app, workRoot, row) {
  if (!path.isAbsolute(row.cwd || '')) unavailable();
  const relative = path.relative(path.resolve(workRoot, 'temp'), row.cwd);
  if (relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)) return null;
  if (!relative || process.env.SODUWORK_FORK_SHARED !== '1') unavailable();
  const folders = require('../pi-session/resume-cwd');
  const binding = folders.read(app, row.id);
  if (!binding || !folders.samePath(binding.cwd, row.cwd)) unavailable();
  folders.check(binding, row.cwd);
  return { cwd: row.cwd, binding };
}

function verifyOwner(app, actor, id) {
  const file = path.join(app.getPath('userData'), 'session-memory-bindings', digest(id) + '.json');
  const binding = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (binding.owner !== actor.owner || binding.hub !== new URL(actor.identity.hub).origin ||
      !Array.isArray(binding.ids) || binding.ids.length || binding.historyProtection) unavailable();
}

function select({ snapshot, coverage, localBusyRunnerIds }, saved, through, inherited, anchor) {
  if (!coverage.complete || coverage.unresolvedTools?.length || localBusyRunnerIds?.length ||
      !coverage.sources?.length || coverage.sources.some(item => !catalog.runtime(item.adapterId)) || snapshot.goal ||
      snapshot.historyRecovery || saved.some(item => item.done === false)) unavailable();
  const messages = snapshot.messages;
  const transcript = conversationTranscriptMessages(messages);
  if (saved.length && JSON.stringify(transcript) !== JSON.stringify(conversationTranscriptMessages(saved))) unavailable();
  // The visible Pi bubble owns the first raw index of a continued reply.
  // Expand only its verified chain. cut() still requires a terminal answer.
  if (Number.isSafeInteger(through) && through > 0 && messages[through + 1]?.continuation) {
    const reply = piDisplayReply(messages, through);
    if (!reply || reply.text !== anchor) unavailable();
    through = reply.end - 1;
  }
  const selected = !messages.length && inherited.length && through === undefined
    ? { turns: inherited, offset: 0, sendFrom: 0, through: -1 }
    : cut(messages, through, inherited);
  if (through !== undefined && (anchor !== selected.turns.at(-1)[1] || !anchor)) unavailable();
  return { ...selected, revision: digest(JSON.stringify([transcript, coverage.sources])) };
}

function verifySegments(app, actor, row) {
  const record = segments.read(app, row.id);
  if (record) {
    segments.assertOwner(app, record, actor.identity);
    if (record.deviceShared || record.deviceTransferId || record.savedCopy) unavailable();
  }
  const ids = new Set([row.id]);
  for (const part of record ? [...record.segments, record.active] : []) {
    if (!part.sessionId || !catalog.runtime(part.adapterId)) unavailable();
    ids.add(part.sessionId);
  }
  if (row.historyAliasIds?.some(id => !ids.has(id))) unavailable();
  return { record, ids };
}

function choice(adapterId, model, mode) {
  const runtime = typeof adapterId === 'string' && catalog.runtime(adapterId);
  if (!runtime) unavailable();
  const result = { adapterId };
  if (runtime.accessControl?.approval !== 'acp-request' || mode === 'readonly' || mode === 'full') result.mode = mode;
  if (model?.name) {
    if (typeof model.name !== 'string' || model.name.length > require('../../core/model-choice').nameLimit(model.name) ||
        /[\r\n\0]/.test(model.name)) unavailable();
    result.name = model.name;
    if (model.providerId) {
      if (typeof model.providerId !== 'string' || model.providerId.length > 300 || /[\r\n\0]/.test(model.providerId)) unavailable();
      result.providerId = model.providerId;
    }
  }
  if (require('./thinking-capabilities').LEVELS.includes(model?.thinkingLevel)) result.thinkingLevel = model.thinkingLevel;
  return result;
}

// Only an attached, continuable preview owns an unsent picker choice.
// A renderer may narrow access but can never create a new full-access grant.
function selectedPreview(session, event, id, preview, saved) {
  const view = session.get(preview.ref);
  if (!view?.historyPreview || !view.localReplica || view.sessionId !== id || view.detached ||
      view.attachedWindow?.webContents !== event.sender || !view.snapshot().execution?.canContinueOnDevice) unavailable();
  const same = saved.adapterId === preview.adapterId;
  const perRequest = catalog.runtime(preview.adapterId)?.accessControl?.approval === 'acp-request';
  let mode = same ? saved.mode : 'standard';
  if (!same && !perRequest && saved.mode === 'readonly') mode = 'readonly';
  if (preview.mode === 'readonly' || preview.mode === 'standard' && mode === 'full') mode = preview.mode;
  if (preview.mode === 'full' && mode !== 'full') unavailable();
  // A name-only legacy preview must not erase a verified provider route.
  const sameModel = same && saved.name === preview.name;
  const providerId = preview.providerId || (sameModel ? saved.providerId : undefined);
  const thinkingLevel = preview.thinkingLevel ?? (sameModel && saved.providerId === providerId ? saved.thinkingLevel : undefined);
  return choice(preview.adapterId, { name: preview.name, providerId, thinkingLevel }, mode);
}

async function preferences(app, session, row, actor, record) {
  const live = session.findBySessionId(row.id);
  const active = record?.active;
  let adapterId = active?.adapterId || row.adapterId || 'pi';
  let model;
  if (live && !live.localReplica) {
    const identity = live.usageIdentity;
    if (live.adapterId !== adapterId || !identity || identity.accountScope !== actor.owner ||
        identity.clientId !== actor.identity.clientId || identity.hub !== actor.identity.hub) unavailable();
    const snapshot = live.snapshot();
    const selection = snapshot.modelSelection;
    // Match captureTurn for routes resolved by a v2 Hub. Legacy provider
    // labels alone cannot pin a route.
    const resolved = selection?.model?.quotaVersion === 2 && selection.model.providerId ? selection.model : null;
    model = { name: selection?.name || resolved?.selectionName || resolved?.id,
      providerId: selection?.providerId || resolved?.providerId, thinkingLevel: snapshot.thinking?.level };
  } else if (adapterId === 'pi') {
    model = active?.modelName ? { name: active.modelName, providerId: active.modelProviderId, thinkingLevel: active.reasoningEffort }
      : await require('../pi-session/session').archivedModelSelection(app, active?.sessionId || row.id);
    if (!record && model?.adapterId) adapterId = model.adapterId;
  } else {
    const saved = require('./model-selection').savedRunnerChoice(app, active?.sessionId || row.id, active);
    model = { ...saved, thinkingLevel: saved.reasoningEffort };
  }
  const policy = await require('./device-local-continuation.cjs')
    .nativeAccessPolicy(app, row, actor, session, adapterId, row.cwd);
  return choice(adapterId, model, policy?.mode || 'standard');
}

async function read({ app, session, history, workRoot, actor, id, through, inherited, positions, anchor }) {
  if (!id || typeof id !== 'string' || id.length > 512) unavailable();
  const row = await history.store.get(id);
  if (row?.id !== id || row.cached || row.deleted || row.archived || row.workOnly || row.cloud ||
      row.accountProjection || row.remoteProjection || row.accountConversation || row.taskId ||
      row.continuedSavedCopy || !catalog.runtime(row.adapterId || 'pi')) unavailable();
  const { record, ids } = verifySegments(app, actor, row);
  function guard(native) {
    access.assertCurrent(app, actor);
    if (session.findBySessionId(id)?.inFlight?.() || session.deviceTransfer?.()?.blocked(id) ||
        native && (!ids.has(native.id) || native.historyNativeOwners?.length) ||
        !access.usesDeviceChatContext(app, { chatId: id }, row, native)) unavailable();
    access.assertReadable(app, id, actor, native ? { ...row, ...native, id } : row);
  }
  guard();
  verifyOwner(app, actor, id);
  const native = await require('./device-history-native.cjs').read({ app, session, row, guard, expectedManifest: record });
  const settings = await preferences(app, session, row, actor, record);
  const saved = await history.store.conversationTranscript(id, { includeDraftState: true });
  const latest = await history.store.get(id);
  guard();
  if (segments.read(app, id) !== record || JSON.stringify(row) !== JSON.stringify(latest)) unavailable();
  verifyOwner(app, actor, id);
  const sourceTitle = require('./titles').decorate(app, row).title || '未命名对话';
  const pick = select(native, saved, through, inherited, anchor);
  return { parent: id, sourceTitle, directory: workspace(app, workRoot(), row), preferences: settings, ...pick,
    origins: require('./local-fork-materials.cjs').origins(id, native.snapshot.messages, pick, positions) };
}

module.exports = { read, select, verifyOwner, verifySegments, selectedPreview, workspace };
