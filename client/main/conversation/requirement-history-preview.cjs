'use strict';

const access = require('./history-access');
const { epoch } = require('./message-time');
const changed = () => Object.assign(Error('会话历史已更新，请重新打开'), { code: 'REQUIREMENT_PREVIEW_CHANGED' });

function taskIds(row) {
  return [...new Set([row.taskId, row.taskRef, row.activeTaskId, row.acceptanceReview?.taskRef,
    ...(Array.isArray(row.taskIds) ? row.taskIds : []),
    ...(Array.isArray(row.taskBindings) ? row.taskBindings.map(binding => binding?.taskId) : [])]
    .filter(id => typeof id === 'string' && id && id.length <= 320 && !Object.hasOwn(Object.prototype, id) && id !== 'prototype'))];
}
function localRow(row) {
  return row && !row.deleted && !row.cached && !row.cloud && !row.accountConversation &&
    !row.remoteProjection && !row.accountProjection && !row.source && !row.deviceTransferId &&
    !row.importedHistory && !row.importDigest && !row.sourceSessionId && !row.sourceClientId && !row.sourceLocalId &&
    (!row.location || row.location === 'local') && (!row.locationMode || row.locationMode === 'local') &&
    row.adapterId !== 'account-sync' && !row.id?.startsWith('rq-ordinary-') && !row.id?.startsWith('rq-view-');
}
function eligible(row) {
  return localRow(row) && (taskIds(row).length > 0 || Boolean(row.acceptanceReview || row.requirementContext));
}

// Called in the SQLite worker after verifying the checksum of the stored bytes.
// Only a bounded display window crosses into the main process.
function window(body, limit, before, toolBefore) {
  if (!body?.snapshot || body.imported) return null;
  const { messages, tools } = body.snapshot;
  const end = Math.min(before ?? messages.length, messages.length);
  let start = Math.max(0, end - limit);
  const toolPages = require('../pi-session/requirement-tool-page.cjs');
  const sources = body.coverage?.sources || [];
  const { display } = require('./history-message.cjs');
  const visible = [];
  let messageBytes = 2;
  // Reserve the rest of the 8 MiB IPC envelope for the separately paged tool
  // receipts and their ownership arrays. Tool navigation keeps these rows fixed.
  for (let index = end - 1; index >= start; index--) {
    const { row: message, size } = display(messages[index]);
    if (messageBytes + size + 33 > 6 * 1024 * 1024) break;
    messageBytes += size + 33; visible.push(message);
  }
  start = end - visible.length;
  const selected = toolPages.page(tools, start, end, toolPages.cursor({ toolBefore }));
  const slice = require('./native-agent-source.cjs').restoreRunnerSources({ messages: visible.reverse(), tools: selected.tools }, sources);
  const groups = new Map();
  for (const tool of slice.tools) {
    const index = Number(tool.after || 0);
    if (!groups.has(index)) groups.set(index, []);
    groups.get(index).push(tool);
  }
  const items = slice.messages.map((message, i) => ({ ...message, historyTools: groups.get(start + i) || [] }));
  const bytes = Buffer.byteLength(JSON.stringify(items));
  if (bytes > 8 * 1024 * 1024) throw Error('需求历史窗口超过传输上限，请缩小窗口');
  let userIndex;
  for (let index = start - 1; index >= 0; index--) {
    if (messages[index].role === 'user') { userIndex = index; break; }
  }
  const metrics = require('../pi-session/turn-metrics').collector(body.snapshot, {}, start, end);
  for (let i = start; i < end; i++) metrics.visit(messages[i], i);
  const saved = new Map((body.snapshot.turnMetrics || []).map(row => [row.fromMessage, row]));
  const turnMetrics = metrics.finish().map(row => {
    const receipt = saved.get(row.fromMessage);
    return receipt ? { ...row, ...receipt, toMessage: row.toMessage } : row;
  });
  return { items, turnMetrics, toolPageBefore: selected.before, start, end, total: messages.length, bytes, digest: body.digest, userIndex,
    partial: !body.coverage?.complete || Boolean(body.nativeConflict || body.nativeReadError || body.taskOutputIncomplete),
    modelName: body.snapshot.modelSelection?.name,
    userSubmissionId: messages[userIndex]?.submissionId,
    userInstallOnly: require('../../core/named-deliverables').packageAuthoring(messages[userIndex]?.plugins), turnStartedAt: epoch(messages[userIndex]?.sentAt),
    nextIsUser: messages[end]?.role === 'user' };
}

async function create({ app, row, captured, currentActor, store, cache, session, workRoot, attachments, materialize }) {
  if (!eligible(row) || !captured.readScope || !store.requirementHistoryWindow) return null;
  const authorize = () => access.assertReadable(app, row.id, currentActor(captured), row);
  authorize();
  const profile = app.getPath('userData');
  const record = require('./runtime-segments').read(app, row.id, true);
  const hostHistory = row.deviceHistory ? null :
    require('./controlled-only-requirement-history.cjs').open({ app, row, record, captured, currentActor });
  const segments = record ? [...record.segments, record.active] : [{ adapterId: row.adapterId, sessionId: row.id }];
  const refs = [...new Set(segments.filter(part => part?.adapterId && part.adapterId !== 'pi').map(part => part.sessionId))];
  const generationOf = () => store.previewGeneration(row.id, profile, refs);
  let firstVersion = hostHistory ? null : await generationOf();
  let unavailableCode;
  if (!hostHistory && !firstVersion && materialize) {
    // Older sessions can have just their original journal. Materialization is
    // needed only once and cannot start a model or acquire business authority.
    try { await materialize(row.id); }
    catch (error) {
      if (error.historyAccessFailure ||
          !['NATIVE_HISTORY_MISSING', 'NATIVE_HISTORY_UNAVAILABLE', 'RUNNER_HISTORY_BUSY'].includes(error.code)) throw error;
      unavailableCode = error.code;
    }
    row = await store.get(row.id);
    if (!eligible(row)) throw Error('会话归属已变化，请重新打开');
    authorize();
    firstVersion = await generationOf();
  }
  const bodyMissing = !hostHistory && !firstVersion;
  let openedDigest, openedJournals, partial = false, snapshotModel, hostClosed = false;
  const scope = captured.historyEpoch;
  async function verifyHostHistory() {
    const latest = await store.get(row.id);
    if (hostClosed || latest?.id !== row.id || !eligible(latest) || latest.revision !== row.revision ||
        latest.replicaRevision !== row.replicaRevision) throw changed();
    access.assertReadable(app, latest.id, currentActor(captured), latest);
    await hostHistory.verify();
    authorize();
  }
  const visibleItems = items => Promise.all(items.map(async item => {
    if (!item.attachments?.length) return item;
    const files = await attachments(item);
    const visible = require('../pi-session/attachment-contract').publicFiles(files);
    return { ...item, attachments: visible.map((file, index) => ({ ...file, availability: files[index].availability })) };
  }));
  async function readWindow(limit, before, toolBefore) {
    if (bodyMissing) return { items: [], start: 0, end: 0, total: 0 };
    if (hostHistory) {
      await verifyHostHistory();
      const page = window(hostHistory.body, limit, before, toolBefore);
      const items = await visibleItems(page.items);
      await verifyHostHistory();
      partial = page.partial;
      return { ...page, items };
    }
    const version = firstVersion || await generationOf();
    firstVersion = null;
    if (!version || openedDigest && version.digest !== openedDigest || version.catalog !== row.revision)
      throw changed();
    const journals = JSON.stringify(version.taskJournals || []);
    if (openedJournals && openedJournals !== journals) throw changed();
    const generation = JSON.stringify(version);
    const key = JSON.stringify(['requirement', row.id, limit, before, toolBefore]);
    cache.select(scope);
    let page = cache.get(key, scope, generation)?.body;
    if (!page) {
      page = await store.requirementHistoryWindow(row.id, limit, before, profile, version.taskJournals, toolBefore);
      if (!page || page.digest !== version.digest)
        throw changed();
      currentActor(captured);
      cache.set(key, scope, generation, page.bytes * 3, null, page);
    }
    openedDigest = page.digest;
    openedJournals = journals;
    partial = page.partial;
    snapshotModel = page.modelName;
    const items = await visibleItems(page.items);
    const latest = await generationOf();
    if (JSON.stringify(latest?.taskJournals || []) !== journals || latest?.catalog !== version.catalog || latest?.digest !== version.digest || latest.external !== version.external)
      throw changed();
    authorize();
    return { ...page, items: cache.accepts(page.bytes * 3) ? structuredClone(items) : items };
  }
  const ids = taskIds(row);
  const active = record?.active;
  const adapterId = active?.adapterId || row.adapterId || 'pi';
  const selection = require('./model-selection').savedRunnerChoice(app, active?.sessionId || row.id, active);
  const name = selection.name || row.modelName;
  let accessMode;
  if (row.cwd && (record?.accessPolicy || adapterId === 'pi')) {
    try {
      const workspaces = require('./workspace-binding.cjs');
      let recorded;
      const binding = workspaces.read(app, row.id, stat => { recorded = stat; });
      const stored = binding && !workspaces.at(binding, row.cwd)
        ? await workspaces.previewRemount(app, row, binding, recorded, { actor: captured, session, workRoot, validate: authorize })
        : binding;
      if (!binding || (stored && workspaces.at(stored, row.cwd))) {
        const policy = adapterId === 'pi' ? await require('../pi-session/session').archivedAccessPolicy(app, active?.sessionId || row.id, row.cwd, stored)
          : require('../access-control/policy').normalize(workspaces.rebasePolicy(record.accessPolicy, stored), row.cwd);
        accessMode = policy?.mode;
      }
    } catch (_) { /* Execution revalidates permissions if the saved workspace has moved. */ }
  }
  const canContinue = !Object.hasOwn(require('../agent-runtime/retired-runtimes.cjs'), adapterId);
  const [view, requirementDeliveryReceipts] = await Promise.all([require('./local-history-view.cjs').create({
    row: { ...row, ...(hostHistory && !row.title ? { title: row.taskTitle } : {}),
      deviceHistory: true, historyContentState: bodyMissing ? 'missing' : 'available' },
    readWindow, historyPreview: true, allowContinuation: canContinue, requirementPreview: true,
    canForkOnDevice: access.isDeviceChat(row, access.classifyLocal(app, row.id, row)),
    choice: { ...selection, adapterId, name, label: name, accessMode }, historyOutputTaskIds: ids }),
    store.requirementOutputReceipts(app.getPath('userData'), captured.identity?.hub, captured.owner, row.id)]);
  view.toolDetail = async id => {
    authorize();
    if (hostHistory) {
      await verifyHostHistory();
      return require('../pi-session/tool-detail').find(hostHistory.body.snapshot.tools, id);
    }
    const before = await generationOf();
    if (!before || before.catalog !== row.revision || before.digest !== openedDigest || JSON.stringify(before.taskJournals || []) !== openedJournals)
      throw changed();
    const detail = await store.requirementToolDetail(row.id, id, profile, before.taskJournals);
    if (JSON.stringify(await generationOf()) !== JSON.stringify(before) || detail && detail.digest !== openedDigest)
      throw changed();
    authorize();
    return detail?.tool || null;
  };
  if (hostHistory) {
    const close = view.close;
    view.close = async () => { hostClosed = true; return close(); };
  }
  if (!hostHistory && row.cwd && (!bodyMissing || record?.artifactHistory?.items?.length)) {
    let closed = false, loading, versionReaders, archive, checking;
    const guard = () => {
      if (closed) throw Error('会话已关闭，请重新打开成果');
      currentActor(captured);
    };
    const verify = async () => {
      guard();
      // A visible gallery can ask for several authorized previews in the same frame.
      // Share only the in-flight read. A later access checks the current generation.
      if (!checking) checking = Promise.all([store.get(row.id), store.deviceHistoryVersion(row.id)])
        .finally(() => { checking = null; });
      const [latest, digest] = await checking;
      guard();
      if (!eligible(latest) || latest.cwd !== row.cwd || digest !== (openedDigest || null)) throw changed();
      access.assertReadable(app, row.id, currentActor(captured), latest);
    };
    const artifacts = require('./device-history-artifacts.cjs');
    const cwd = row.deliveryWorkspaceKey ? require('./delivery-workspace.cjs').resolve(row.cwd, row.deliveryWorkspaceKey).draftRoot : row.cwd;
    let reader = artifacts.view(cwd, record?.artifactHistory, guard, verify);
    const load = async () => {
      guard();
      if (!loading) loading = (async () => {
        if (!openedDigest || !store.requirementArtifactHistory) return;
        const key = JSON.stringify(['requirement-files', row.id]);
        const version = JSON.stringify([row.revision, row.cwd, record?.at, openedDigest, openedJournals, require('node:crypto').createHash('sha256')
          .update(JSON.stringify(requirementDeliveryReceipts)).digest('hex')]);
        cache.select(scope);
        let history = cache.get(key, scope, version)?.body;
        if (!history) {
          history = await store.requirementArtifactHistory(row.id, openedDigest, { profile, row: { id: row.id, cwd: row.cwd, taskIds: ids,
            deliveryWorkspaceKey: row.deliveryWorkspaceKey, retained: record?.artifactHistory }, receipts: requirementDeliveryReceipts,
            journals: JSON.parse(openedJournals || '[]'), workRoot: workRoot?.() });
          await verify();
          if (history) cache.set(key, scope, version, Buffer.byteLength(JSON.stringify(history)) * 3, null, history);
        }
        if (history) {
          archive = history.archive;
          reader = artifacts.archivedView(profile, row.id, cwd, history, guard, verify);
          reader.deliveryLink = require('./delivery-workspace.cjs').historyLinks(row, history);
        }
      })().catch(error => { loading = null; throw error; });
      await loading;
      guard();
    };
    view.historyArtifacts = {
      authorize: verify, prepare: file => reader.prepare(file), contains: file => reader.contains(file),
      verify: (...args) => reader.verify(...args), snapshot: () => reader.snapshot(),
      async snapshotAsync(verified) { await load(); return reader.snapshotAsync(verified); },
      async findImage(id) { await load(); return reader.findImage(id); },
      readSkill: item => reader.readSkill(item), readPlugin: (item, profile) => reader.readPlugin(item, profile),
      packageFiles: item => reader.packageFiles?.(item) || [], missingOutputs: items => reader.missingOutputs?.(items),
      verifyPlugin: item => reader.verifyPlugin(item), deliveryLink: (...args) => reader.deliveryLink?.(...args),
    };
    require('./artifact-runtime').bindTurnArchives(view, async (scope, verified) => {
      await load();
      versionReaders ||= require('./artifact-versions.cjs').createReaderProvider(profile, row.id, archive, guard, verify);
      return versionReaders(scope, verified);
    });
    const close = view.close;
    view.close = async () => { closed = true; return close(); };
  }
  // A complete saved list is sufficient to paint immediately. Only this
  // preview's checks can make it current, since a delivery can commit without
  // its submitting desktop receiving the response.
  const displayReceipts = { tasks: { ...requirementDeliveryReceipts.tasks }, indexedTaskIds: [] };
  // A genuinely unstarted local form cannot already have published a turn.
  if (!bodyMissing && row.workOnly && !row.nativeSessionStarted && !record?.active?.started && !(row.count > 0) &&
      view.snapshot().history?.totalMessages === 0)
    for (const id of ids) if (!displayReceipts.tasks[id]?.length) {
      displayReceipts.tasks[id] = [];
      displayReceipts.indexedTaskIds.push(id);
    }
  const bindings = (Array.isArray(row.taskBindings) ? row.taskBindings : []).filter(binding => ids.includes(binding?.taskId));
  const bound = new Set(bindings.map(binding => binding.taskId));
  const selectedTask = row.activeTaskId || row.taskId || row.taskRef || row.acceptanceReview?.taskRef || (ids.length === 1 ? ids[0] : '');
  for (const id of ids) if (!bound.has(id))
    bindings.push({ taskId: id, title: id === selectedTask ? row.taskTitle || '' : '' });
  // Keep business metadata on the display reply. The preview handle remains a
  // passive reader; the first action must acquire a separately authorized native handle.
  view.requirementPreview = { taskId: row.taskId || selectedTask, taskTitle: row.taskTitle || '',
    taskBindings: bindings, taskIds: ids, activeTaskId: selectedTask,
    collaboration: Boolean(ids.length), cwd: row.cwd || '',
    requirementContext: require('./requirement-context').publicContext(app, row.id),
    acceptanceSession: await require('./acceptance-session').attach(app, { sessionId: row.id, taskIds: ids },
      { resumed: true }, captured.identity) };
  currentActor(captured);
  const hasPresentedInputAttachment = view.hasPresentedInputAttachment;
  view.hasPresentedInputAttachment = (...args) => { authorize(); return hasPresentedInputAttachment(...args); };
  for (const key of ['uiSnapshot', 'historyRow', 'snapshot']) {
    const read = view[key];
    view[key] = (...args) => {
      currentActor(captured);
      const value = read(...args);
      if (key === 'historyRow') return value;
      return { ...value, requirementDeliveryReceipts: displayReceipts,
        ...(!name && snapshotModel ? { modelSelection: { name: snapshotModel, model: { id: snapshotModel, label: snapshotModel } } } : {}),
        ...(bodyMissing && unavailableCode ? { historyRecovery: { mode: 'metadata-only', incomplete: true,
          ...(unavailableCode === 'RUNNER_HISTORY_BUSY' ? { retryable: true } : {}),
          reason: '暂时无法读取这条需求会话的本地正文，可以查看已保存的需求卡片' } } : {}),
        ...(partial ? { historyRecovery: { mode: 'device-history', incomplete: true, reason: '已显示这台电脑上保存的部分记录' } } : {}) };
    };
  }
  return view;
}

module.exports = { localRow, eligible, window, create };
