'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const native = require('./device-history-native.cjs');
const archive = require('./device-artifact-archive.cjs');
const piArtifacts = require('./pi-history-artifacts.cjs');
const { hasUnresolvedTools } = require('./tool-terminal-receipts.cjs');
const { withTranscript, incompleteReason } = require('./conversation-body.cjs');
const { conversationTranscriptEntries } = require('./conversation-transcript.cjs');
const { mergeNativeEvidence } = require('./history-evidence.cjs');
const { accountId } = require('../device-auth-request');
const SCHEMA = 'soduwork.device-history/v1';
const JOURNAL_RECHECK_DELAY_MS = 200;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fields = ['id', 'title', 'adapterId', 'modelName', 'taskId', 'taskTitle', 'taskIds', 'taskBindings', 'activeTaskId',
  'createdAt', 'at', 'count', 'state', 'status', 'archived', 'creator', 'usedHarnesses'];
function metadata(row) { return Object.fromEntries(fields.filter(key => row[key] !== undefined).map(key => [key, row[key]])); }
function replayedUsage(snapshot, row) {
  const usage = require('./used-harnesses');
  const replayed = usage.fromTimeline(snapshot);
  return replayed.length ? { usedHarnesses: usage.merge(replayed, row.usedHarnesses) } : {};
}
function locallyReceivedArtifacts(row, data) {
  return Boolean(row?.deviceTransferId && row.deviceTransferId === data?.imported?.transferId &&
    row.deviceTransferId === data?.localArtifactHistory?.transferId);
}
function currentReceiver(row, data, manifest, identity) {
  return Boolean(identity && row.deviceTransferId && row.deviceTransferId === data?.imported?.transferId &&
    row.deviceTransferDigest === data.imported.sha256 && row.creator?.account === accountId(identity) &&
    row.creator?.hub === identity.hub && manifest?.deviceTransferId === row.deviceTransferId &&
    manifest.owner === row.workOwner && manifest.hub === identity.hub &&
    row.workOwner === require('../platform-connections/runtime.cjs').scope(identity));
}
function assertSettled(data) {
  if (hasUnresolvedTools(data))
    throw Object.assign(Error('历史中有工具缺少终结回执，结果尚未确认，暂时只能查看，不能恢复执行或迁移'), { code: 'HISTORY_UNRESOLVED_TOOLS' });
}
function pendingTailChanged() {
  return Object.assign(Error('最后一条消息的发送状态已变化，请重新打开会话后确认。'), { code: 'HISTORY_PENDING_USER_TAIL_CHANGED' });
}
function historyChanged() {
  return Object.assign(Error('历史记录已变化，请重新读取'), { code: 'HISTORY_CONCURRENT_UPDATE' });
}
function create({ app, session, store, resolve, guard, authorize, authorizeContinuation = authorize, allowsReplyFiles = () => false,
  onToolsSettled = () => {}, onArtifactsChanged = () => {}, requiresNativeEvidence = () => false, usesDeviceDialogue = () => false, allowsArtifacts = () => false, workRoot, identityOf, register, runtime }) {
  const pending = new Map(), writers = new Map();
  const indexedMessages = new WeakMap();
  let background = Promise.resolve();
  const scheduled = new Set();
  function artifactsChanged(id, previous, latest, restored = false) {
    if (!isDeepStrictEqual(previous, latest)) onArtifactsChanged(id, restored);
  }
  function readGuard(row, verify, capturingTurn = false) {
    const check = guard(row, capturingTurn); let evidence = row;
    const combined = nativeRow => {
      try {
        evidence = mergeNativeEvidence(evidence, nativeRow);
        check(evidence); verify?.(evidence);
      }
      catch (error) { error.historyAccessFailure = true; throw error; }
    };
    combined.evidence = () => evidence;
    return combined;
  }
  async function recoverImages(row, data, history, check, created) {
    if (!data || row.deviceTransferId || data.imported || data.historyProtection || check.evidence().historyProtection ||
        !data.coverage?.sources) return history;
    for (const [adapter, reader] of [['kimi', './kimi-history-images.cjs'], ['qwen', './qwen-history-overviews.cjs']]) {
      if (!data.coverage.sources.some(source => source.adapterId === adapter)) continue;
      if (!allowsArtifacts(check.evidence())) return history;
      try { history = await require(reader).recover(app, row, data, history, check, created); }
      catch (error) { check(); if (error.historyAccessFailure) throw error; }
    }
    return history;
  }
  async function restoreArchiveReceipts(row, data, check, upgradeImages = true) {
    const images = upgradeImages && data?.coverage?.sources?.some(source => ['kimi', 'qwen'].includes(source.adapterId));
    if ((!data?.localArtifactHistory?.archive && !images) || data?.historyProtection || check.evidence().historyProtection) return data;
    const received = locallyReceivedArtifacts(row, data);
    if (!received && (data.imported || !allowsArtifacts(check.evidence()))) return data;
    function current() {
      check();
      if (received) authorize(check.evidence());
    }
    let localArtifactHistory = data.localArtifactHistory;
    if (localArtifactHistory?.archive) {
      localArtifactHistory = await archive.rebind(app.getPath('userData'), row.id, localArtifactHistory, current);
      if (!received) localArtifactHistory = await require('./artifact-versions.cjs')
        .pinLegacyDeliveries(app.getPath('userData'), row.id, localArtifactHistory, current, data.snapshot);
    }
    if (localArtifactHistory?.archive?.pendingFiles?.length) {
      try {
        localArtifactHistory = await archive.preserve(app.getPath('userData'), row.id, localArtifactHistory,
          localArtifactHistory, current, { readWorkspace: false });
      } catch (error) {
        current();
        if (error.historyAccessFailure) throw error;
      }
    }
    const createdOriginals = [];
    if (images) localArtifactHistory = await recoverImages(row, data, localArtifactHistory, check, createdOriginals);
    current();
    if (localArtifactHistory === data.localArtifactHistory) return data;
    if (data.deferredHistoryImages) {
      const complete = await store.deviceHistory(row.id);
      current();
      if (!complete || complete.digest !== data.digest) throw historyChanged();
      data = complete;
    }
    const { digest: oldDigest, savedAt, ...body } = data;
    const updated = { ...body, localArtifactHistory };
    let result;
    try {
      result = await store.saveDeviceHistory(row.id, updated, { expectedRevision: row.replicaRevision,
        expectedTransferId: row.deviceTransferId || '', expectedHistoryDigest: oldDigest });
    } finally {
      await archive.retire(app.getPath('userData'), row.id, data.localArtifactHistory?.archive, localArtifactHistory.archive,
        !!result?.ok, createdOriginals).catch(() => {});
    }
    current();
    if (result.ok) {
      artifactsChanged(row.id, data.localArtifactHistory, localArtifactHistory);
      return { ...updated, digest: result.digest, savedAt };
    }
    const concurrent = await store.deviceHistory(row.id);
    current();
    if (concurrent?.digest === digest(updated)) return concurrent;
    throw Object.assign(Error('历史记录已变化，请重新读取'), { code: 'HISTORY_CONCURRENT_UPDATE' });
  }
  // Commit the immutable bytes before releasing the runtime's turn queue. A
  // native transcript read can lag that boundary and is refreshed separately.
  function captureTurn(id, { workspace, ref, journal, snapshot, assertCurrent }) {
    const predecessor = writers.get(id);
    const work = (async () => {
      await predecessor?.catch(() => {});
      const row = await resolve(id);
      if (!row || row.deleted || row.cached || row.cloud) return;
      const check = readGuard(row, assertCurrent, true);
      const priorBody = await store.deviceHistory(row.id);
      check(priorBody?.historyProtection ? { historyProtection: priorBody.historyProtection } : undefined);
      const requirement = !priorBody?.imported && require('./requirement-history-preview.cjs').eligible(row);
      if (requirement) authorize(check.evidence());
      else if (row.historyProtection || priorBody?.historyProtection) return;
      if (priorBody?.imported || row.deviceTransferId) {
        const manifest = require('./runtime-segments').read(app, row.id);
        if (!currentReceiver(row, priorBody, manifest, identityOf())) return;
        authorize(row);
      } else if (!requirement && !allowsArtifacts(row)) return;
      const workspaces = require('./delivery-workspace.cjs');
      const artifacts = require('./device-history-artifacts.cjs');
      let root;
      if (workspace) {
        if (workspace.key !== row.deliveryWorkspaceKey) throw Error('会话成果目录已变化');
        root = workspaces.root(row.cwd, workspace);
      } else {
        // A shared project cannot supply a scratch receipt by using its basename.
        const directory = requirement && require('./runtime-segments').read(app, row.id, true)?.cwd === row.cwd
          ? path.basename(row.cwd) : ref;
        if (!workRoot || row.deliveryWorkspaceKey) return;
        root = await fs.realpath(row.cwd).catch(() => '');
        const base = workRoot();
        const bindings = require('./workspace-binding.cjs');
        const binding = !row.deviceTransferId && !priorBody?.imported && bindings.read(app, row.id);
        const allocated = binding?.scratchRef ? bindings.ownsScratch(binding, base, row.cwd, root)
          : artifacts.isScratchDirectory(base, row.cwd, root, directory);
        if (!allocated && !(requirement && bindings.ownsBoundScratch(binding, base, row.cwd, root))) return;
      }
      if (!journal.turnId || !journal.files?.length || journal.truncated || !artifacts.matchesJournalRoot(root, journal.cwd)) return;
      const prior = !priorBody?.imported || locallyReceivedArtifacts(row, priorBody) ? priorBody?.localArtifactHistory : undefined;
      const collected = await artifacts.capture({ row: { ...row, cwd: root },
        previous: prior, journal: journal.cwd === root ? journal : { ...journal, cwd: root },
        verifiedTurn: true, snapshot, executionCwd: workspace?.projectRoot || root });
      check();
      const profile = app.getPath('userData');
      const history = collected ? await archive.preserve(profile, row.id, collected, prior, check,
        { pinLegacyDeliveries: !row.deviceTransferId }) : prior;
      const replies = require('./reply-files.cjs');
      const replyFiles = !requirement && !priorBody?.imported && !row.deviceTransferId && allowsReplyFiles(check.evidence())
        ? replies.capture(root, journal, snapshot, history?.archive).filter(file => replies.safeSource(root, file)) : [];
      if (!collected && !replyFiles.length) return;
      if (row.deviceTransferId) history.transferId = row.deviceTransferId;
      const { digest: oldDigest, savedAt, ...body } = priorBody || {
        snapshot: native.publicSnapshot(snapshot), coverage: { complete: false, sources: [] },
      };
      check();
      const saved = await store.saveDeviceHistory(row.id, { ...body, ...(requirement ? { historyProtection: 'account' } : {}), localArtifactHistory: history }, {
        expectedRevision: row.replicaRevision, expectedTransferId: row.deviceTransferId || '', expectedHistoryDigest: oldDigest ?? null,
        replyFiles,
      });
      if (collected) await archive.retire(profile, row.id, prior?.archive, history.archive, saved.ok).catch(() => {});
      check();
      if (!saved.ok) throw Error('会话成果保存时历史已变化');
      if (!collected) return;
      artifactsChanged(row.id, priorBody?.localArtifactHistory, history);
      let publicationError;
      if (workspace && history.archive && !journal.failedTurn) {
        try {
          const copies = await require('./artifact-versions.cjs').exportTurn({ profile, id: row.id, archive: history.archive,
            turnId: journal.turnId, workspace: workspace.projectRoot, workspaceKey: workspace.key, guard: check });
          if (copies.some(copy => copy.conflict))
            publicationError = Error('会话成果原件已保存。工作目录已有不同内容的同名副本，可从历史成果卡另存。');
        } catch (error) {
          check();
          if (error.historyAccessFailure) throw error;
          publicationError = Error('已归档的原件可从历史成果卡另存。工作副本未能投递，请检查目录权限和可用空间。', { cause: error });
        }
      }
      if (history.archivePending || history.archive?.omitted) throw Error('部分会话成果未完成归档，请保留工作目录中的文件。');
      if (publicationError) throw publicationError;
    })().finally(() => { if (writers.get(id) === work) writers.delete(id); });
    writers.set(id, work);
    return work;
  }
  async function saveOriginalPi(row, body, original, check) {
    const journal = original.journal, prior = body.localArtifactHistory, profile = app.getPath('userData');
    const sameRoot = prior?.root === journal?.cwd;
    const collected = journal && await require('./device-history-artifacts.cjs').capture({
      row: { ...row, cwd: journal.cwd, adapterId: 'pi' }, journal, nativePiEvidence: true, previous: sameRoot ? prior : undefined });
    if (journal && !collected?.items?.length) return body;
    const backup = collected && await archive.preserve(profile, row.id, collected, sameRoot ? prior : undefined, check);
    if (journal && !backup?.archive) return body;
    let history = backup || prior;
    // A newer workspace may already have its own index.html. Keep its current
    // inventory and attach only retired versions that have their own bytes.
    if (backup?.archive && prior?.archive && !sameRoot) {
      const versions = prior.archive.versions || [];
      const key = file => JSON.stringify([file.turnId, file.relative]);
      const recorded = new Set(versions.map(key));
      const added = (backup.archive.versions || []).filter(file => !recorded.has(key(file)));
      history = added.length ? { ...prior, archive: { ...prior.archive, versions: [...versions, ...added] } } : prior;
    }
    const { digest, savedAt, ...updated } = body;
    if (history) updated.localArtifactHistory = history;
    if (!journal || backup?.archive && !backup.archivePending && !backup.archive.omitted) updated.localPiOriginReviewed = original.id;
    let committed = false;
    try {
      check();
      const saved = await store.saveDeviceHistory(row.id, updated, { expectedRevision: row.replicaRevision,
        expectedTransferId: '', expectedHistoryDigest: digest });
      committed = saved.ok;
      if (!committed) throw Object.assign(Error('历史记录已变化，请重新读取'), { code: 'HISTORY_CONCURRENT_UPDATE' });
      check();
      artifactsChanged(row.id, prior, history);
      return { ...updated, digest: saved.digest };
    } finally {
      if (committed) {
        await archive.retire(profile, row.id, prior?.archive, history?.archive, true).catch(() => {});
        if (backup?.archive && backup.archive !== history?.archive)
          await archive.retire(profile, row.id, backup.archive, history?.archive, true).catch(() => {});
      } else await archive.retire(profile, row.id, prior?.archive, backup?.archive, false).catch(() => {});
    }
  }
  async function refresh(id, { verify, journal, rejectedPlugins, pendingPlugins, allowOversizedPrefix = false, updateCatalog = true, checkSource, idlePi, liveHandle } = {}, priorBody) {
    // A stricter caller must inspect its own native ownership receipt instead
    // of borrowing a background read authorized only for the local desktop.
    // A desktop preview may return an incomplete prefix. Never share that job
    // with callers reading a complete native history for export or transfer.
    const key = verify || checkSource || journal || rejectedPlugins?.size || pendingPlugins?.size || allowOversizedPrefix || !updateCatalog || idlePi || liveHandle ? Symbol(id) : id;
    if (pending.has(key)) return pending.get(key);
    const work = (async () => {
      // Preserve per-turn file receipts when an independent strict read overlaps a capture.
      await writers.get(id)?.catch(() => {});
      const row = await resolve(id);
      checkSource?.(row);
      if (!row || row.deleted || row.cached || row.cloud) return null;
      const check = readGuard(row, verify); check();
      const manifest = require('./runtime-segments').read(app, row.id);
      if (row.deviceTransferId) {
        if (manifest?.deviceTransferId !== row.deviceTransferId) {
          const imported = await store.deviceHistory(row.id); check();
          if (imported?.imported?.transferId === row.deviceTransferId && imported.coverage?.complete)
            return restoreArchiveReceipts(row, imported, check);
          throw Object.assign(Error('交接历史尚未完整接收，请先完成迁移'), { code: 'HISTORY_IMPORT_PENDING' });
        }
      }
      // saved() already read and validated these bytes. A second SQLite
      // process may have published another body before this refresh began.
      let previous = priorBody?.digest && store.deviceHistoryVersion && await store.deviceHistoryVersion(row.id) === priorBody.digest
        ? priorBody : await store.deviceHistory(row.id);
      check(previous?.historyProtection ? { historyProtection: previous.historyProtection } : undefined);
      // Local receipt hashes are stored outside portable snapshots and coverage.
      // An imported transcript cannot certify tools from the receiving desktop.
      const previousToolReceipts = previous?.imported || row.deviceTransferId ? [] : previous?.localToolReceipts ?? previous?.localImageReceipts;
      // A second SQLite client can update the body without changing the catalog
      // or lifecycle revision. Never overwrite a generation we did not verify.
      const expected = { expectedRevision: row.replicaRevision, expectedTransferId: row.deviceTransferId || '',
        expectedHistoryDigest: previous?.digest ?? null };
      let data;
      // A provider stop can precede a hidden continuation or a Runner repair.
      // Remember if this read crossed a live turn, even if it settles during I/O.
      const running = () => {
        const handle = liveHandle || session?.findBySessionId?.(row.id);
        return Boolean(handle?.inFlight?.() || handle?.adapterId !== 'pi' && handle?.snapshot?.()?.execution?.running);
      };
      let crossedTurn = running();
      const isRunning = () => (crossedTurn ||= running());
      const piRecovery = require('./unstarted-pi-recovery.cjs');
      const frozenPi = piRecovery.applies(manifest) && !row.deviceTransferId && !previous?.imported
        ? piRecovery.frozen(manifest, previous) : undefined;
      const ordinaryPi = frozenPi !== undefined && usesDeviceDialogue(check.evidence());
      try {
        data = await native.read({ app, session, row, guard: check, runtime, previousToolReceipts, frozenPi, idlePi,
          isRunning,
          previousBusyRunnerIds: previous?.localBusyRunnerIds,
          expectedManifest: manifest, retainsScope: () => !ordinaryPi || usesDeviceDialogue(check.evidence()),
          mayVerifyLegacyRetired: () => !previous?.imported && usesDeviceDialogue(check.evidence()),
          async mayRecoverUnstartedPi(record, verifySources) {
            if (!previous?.digest || !previous.coverage?.complete || !previous.coverage.sources?.length ||
                previous.imported || previous.nativeConflict || previous.historyProtection || row.deviceTransferId ||
                !row.cwd || !record.cwd || path.relative(row.cwd, record.cwd) ||
                !piRecovery.matchesPrefix(record.prefix, previous.snapshot) ||
                !await verifySources()) return false;
            if (hasUnresolvedTools(previous)) {
              // A reserved segment can close before its first send. Only the exact
              // Pi calls already retired into this unchanged prefix may carry over.
              const sources = require('./retired-pi-continuation.cjs').sourcesFor(record, previous, row);
              if (!sources || !isDeepStrictEqual(sources, record.historyRecovery?.retiredPiSources)) return false;
            }
            const evidence = check.evidence();
            if (requiresNativeEvidence(evidence) || !usesDeviceDialogue(evidence)) return false;
            authorize(evidence);
            require('./runtime-segments').assertOwner(app, record, identityOf());
            const dialogue = await store.conversationTranscript(row.id, { includeDraftState: true });
            const digest = await store.deviceHistoryVersion(row.id);
            check();
            return digest === previous.digest && withTranscript(previous, dialogue) === previous;
          },
          mayPreviewOversizedPrefix: () => allowOversizedPrefix && !previous?.imported &&
            usesDeviceDialogue(check.evidence()) && !requiresNativeEvidence(check.evidence()),
          previousSources: previous?.coverage?.complete ? previous.coverage.sources : [], previousSnapshot: previous?.snapshot });
      } catch (error) {
        if (error.history && ['NATIVE_SEGMENT_UNAVAILABLE', 'RUNNER_HISTORY_BUSY', 'HISTORY_TOO_LARGE'].includes(error.code)) {
          const latest = await resolve(id); check();
          if (!latest || latest.deleted || latest.replicaRevision !== row.replicaRevision ||
              latest.deviceTransferId !== row.deviceTransferId)
            throw Object.assign(Error('历史记录已变化，请重新读取'), { code: 'HISTORY_CONCURRENT_UPDATE' });
          if (check.evidence().historyProtection === 'account') error.history.historyProtection = 'account';
        }
        const busy = error.history?.localBusyRunnerIds;
        const newlyBusy = busy?.some(source => !previous?.localBusyRunnerIds?.includes(source));
        if (!previous || error.code !== 'NATIVE_HISTORY_DIVERGED' && !newlyBusy) throw error;
        check();
        // Preserve the sealed body. A missing archive after restart cannot
        // undo an observed admission or prove a previously divergent journal.
        const { digest, savedAt, ...preserved } = previous;
        if (newlyBusy) preserved.localBusyRunnerIds = [...new Set([...(previous.localBusyRunnerIds || []), ...busy])];
        if (error.code === 'NATIVE_HISTORY_DIVERGED') preserved.nativeConflict = { code: error.code, reason: error.message };
        if (check.evidence().historyProtection === 'account') preserved.historyProtection = 'account';
        const result = await store.saveDeviceHistory(row.id, preserved, expected); check();
        if (!result.ok) throw Object.assign(Error('历史记录已变化，请重新读取'), { code: 'HISTORY_CONCURRENT_UPDATE' });
        throw error;
      }
      check();
      previous = await restoreArchiveReceipts(row, previous, check, false);
      expected.expectedHistoryDigest = previous?.digest ?? null;
      if (frozenPi?.length) data.localFrozenPiSources = frozenPi;
      if (previous?.localPiOriginReviewed) data.localPiOriginReviewed = previous.localPiOriginReviewed;
      const original = (!data.localPiOriginReviewed || piArtifacts.needsHtmlUpgrade(previous)) && !previous?.imported && !row.deviceTransferId &&
        !check.evidence().historyProtection && native.retiredPiOrigin(manifest) && allowsArtifacts(check.evidence())
        ? await native.originalPiJournal({ app, session, row, record: manifest, guard: check, previousSources: previous?.coverage?.sources }) : null;
      // A passive checkpoint's fileChanges may still describe the previous
      // run. Keep verified pending writes, but leave the directory scan and
      // final journal to captureTurn or a settled replay (including restart).
      if (isRunning() && !previous?.imported && !row.deviceTransferId && !data.historyProtection) {
        data.localArtifactsPending = true;
        journal = undefined;
      }
      const workspace = data.localArtifactsPending ? undefined : data.localWorkspace, nativeJournal = data.localJournal;
      const pages = [...(original?.localHtml || []), ...(data.localHtml || [])];
      delete data.localHtml;
      delete data.localWorkspace;
      delete data.localJournal;
      const priorCursors = new Map((previous?.coverage?.sources || []).filter(source => source.adapterId !== 'pi')
        .map(source => [source.id, Number(source.revision)]));
      const lostBody = !data.snapshot.messages.length && (previous?.snapshot?.messages?.length ||
        !data.snapshot.tools.length && (previous?.snapshot?.tools?.length || Number(row.count) > 0));
      const regressed = data.coverage.sources.some(source => source.adapterId !== 'pi' &&
        Number(source.revision) < priorCursors.get(source.id));
      if (lostBody || regressed)
        throw Object.assign(Error('原始历史比现有记录少，已保留本机副本'), { code: 'NATIVE_HISTORY_UNAVAILABLE' });
      if (previous?.imported) {
        data.imported = previous.imported;
        if (locallyReceivedArtifacts(row, previous)) data.localArtifactHistory = previous.localArtifactHistory;
      }
      check(previous?.historyProtection ? { historyProtection: previous.historyProtection } : undefined);
      if (check.evidence().historyProtection === 'account') data.historyProtection = 'account';
      // A native transcript refresh must preserve files captured at the owner’s
      // authenticated terminal boundary, including after the desktop restarts.
      if (data.historyProtection && !data.imported && require('./requirement-history-preview.cjs').eligible(row) &&
          previous?.localArtifactHistory) data.localArtifactHistory = previous.localArtifactHistory;
      const identity = data.imported && journal ? identityOf() : null;
      const receivingTurn = currentReceiver(row, data, manifest, identity);
      if (!data.historyProtection && (receivingTurn || !data.imported && allowsArtifacts(check.evidence()))) {
        if (receivingTurn) authorize(check.evidence());
        const prior = data.imported ? data.localArtifactHistory : previous?.localArtifactHistory;
        // Incoming messages and segment metadata cannot attest to files. A new
        // local turn can contribute only its verified on-disk change receipts.
        // The terminal callback owns collection in a managed delivery directory.
        // A passive replay must not attribute unrelated project changes to it.
        const collected = row.deliveryWorkspaceKey ? prior : await require('./device-history-artifacts.cjs').capture({ row, previous: prior, rejectedPlugins, pendingPlugins,
          journal: journal || (!receivingTurn && nativeJournal), nativePiEvidence: !receivingTurn && !journal && Boolean(nativeJournal),
          ...(!receivingTurn ? { workspace, workRoot: workspace ? workRoot?.() : null, retained: manifest?.artifactHistory } : {}) });
        const artifacts = archive.retain(prior, collected);
        check();
        if (artifacts) {
          try {
            data.localArtifactHistory = await archive.preserve(app.getPath('userData'), row.id, artifacts, prior, check,
              { pinLegacyDeliveries: !data.imported });
            if (!data.imported && !row.deviceTransferId && nativeJournal)
              data.localArtifactHistory = await require('./artifact-versions.cjs').repairEarlyPiVersions(
                app.getPath('userData'), row.id, data.localArtifactHistory, nativeJournal, check);
          } catch (error) {
            check();
            if (error.historyAccessFailure) throw error;
            data.localArtifactHistory = { ...artifacts, archivePending: true,
              ...(prior?.archive ? { archive: prior.archive } : {}) };
          }
          if (receivingTurn) data.localArtifactHistory.transferId = row.deviceTransferId;
        }
      }
      const current = await resolve(id); check();
      checkSource?.(current);
      if (!current || current.deleted || current.replicaRevision !== row.replicaRevision ||
          current.deviceTransferId !== row.deviceTransferId) throw Error('历史记录已变化，请重新读取');
      const marker = manifest?.historyRecovery?.transcriptTail;
      const source = data.coverage.sources.at(-1);
      if (marker && manifest.deviceHistoryComplete && !manifest.deviceTransferId && !manifest.deviceShared &&
          !current.deviceTransferId && !requiresNativeEvidence(current) && usesDeviceDialogue(current) &&
          data.coverage.complete && !data.coverage.unresolvedTools?.length && source && !source.dormant &&
          source.id === manifest.active.sessionId && source.adapterId === manifest.active.adapterId &&
          data.snapshot.messages.length > manifest.prefix.messages.length &&
          await store.conversationTranscriptDigest(row.id) === marker.digest) {
        check();
        authorize(current);
        const visible = require('./conversation-transcript.cjs').conversationTranscriptMessages;
        if (visible(manifest.prefix.messages).length === marker.prefixLength &&
            visible(data.snapshot.messages.slice(manifest.prefix.messages.length))[0]?.role === 'user') {
          if (await native.retiredTailAbsent(app, runtime, manifest.segments, marker.sourceId, check)) {
            expected.transcriptTail = marker;
            expected.expectedCatalogRevision = current.revision;
          } else {
            data.nativeConflict = { code: 'HISTORY_UNCONFIRMED_USER_TAIL', reason: '无法确认上一执行段的末条消息状态，已保留两份记录。' };
          }
          check();
          if (require('./runtime-segments').read(app, row.id) !== manifest)
            throw Object.assign(Error('历史记录已变化，请重新读取'), { code: 'HISTORY_CONCURRENT_UPDATE' });
        }
      }
      const createdOriginals = [];
      const images = await recoverImages(row, data, data.localArtifactHistory, check, createdOriginals);
      if (images) data.localArtifactHistory = images;
      let saved;
      try {
        if (pages.length && !row.deviceTransferId && !manifest?.deviceTransferId && !data.imported && !data.historyProtection &&
            !check.evidence().historyProtection && !manifest?.deviceShared && allowsArtifacts(check.evidence())) {
          for (const page of pages) {
            try {
              data.localArtifactHistory = await piArtifacts.recoverPage(app.getPath('userData'), row,
                data.localArtifactHistory, page, check, createdOriginals);
            } catch (error) { check(); if (error.historyAccessFailure) throw error; }
          }
        }
        check();
        saved = await store.saveDeviceHistory(row.id, data, expected);
      } finally {
        await archive.retire(app.getPath('userData'), row.id, previous?.localArtifactHistory?.archive,
          data.localArtifactHistory?.archive, !!saved?.ok, createdOriginals).catch(() => {});
      }
      check();
      if (!saved.ok) throw Object.assign(Error('历史记录已变化，请重新读取'), { code: 'HISTORY_CONCURRENT_UPDATE' });
      indexedMessages.set(data.snapshot.messages, saved.digest);
      data = { ...data, digest: saved.digest };
      if (original && !data.localPiOriginReviewed && !data.historyProtection && allowsArtifacts(check.evidence())) {
        try { data = await saveOriginalPi(row, data, original, check); }
        catch (error) {
          // The current transcript was already committed. A temporarily
          // offline legacy volume can retry without blocking that history.
          check();
          if (error.historyAccessFailure || error.code === 'HISTORY_CONCURRENT_UPDATE') throw error;
        }
      }
      if (updateCatalog) {
        await register([{ ...current, deviceHistory: true, historyContentState: 'available',
          ...replayedUsage(data.snapshot, current),
          ...(data.historyProtection ? { historyProtection: data.historyProtection } : {}) }], { expectedRevision: current.revision });
        check();
      }
      if (workspace?.firstTurnAt && !row.deliveryWorkspaceKey && !row.deviceTransferId && !data.imported &&
          !data.historyProtection && !manifest?.deviceShared && !data.nativeConflict && data.coverage.complete) {
        try {
          const evidence = check.evidence(), origin = data.coverage.sources.find(source => source.id === row.id);
          if (allowsArtifacts(evidence) && !requiresNativeEvidence(evidence))
            require('./workspace-binding.cjs').recoverScratch(app, row, workRoot?.(), workspace, origin?.adapterId);
        } catch { /* A missing or contended legacy binding does not prevent reading the conversation. */ }
      }
      if (hasUnresolvedTools(previous) && !hasUnresolvedTools(data)) onToolsSettled(row.id);
      artifactsChanged(row.id, previous?.localArtifactHistory, data.localArtifactHistory, createdOriginals.length > 0);
      return data;
    })().finally(() => {
      pending.delete(key);
      if (writers.get(id) === work) writers.delete(id);
    });
    writers.set(id, work); pending.set(key, work); return work;
  }
  async function canBackfill(row, receipt) {
    const cwd = await fs.realpath(row.cwd).catch(() => null);
    if (!cwd) return false;
    if (cwd === receipt.root) return true;
    if (!row.deliveryWorkspaceKey) return false;
    try { return require('./delivery-workspace.cjs').resolve(cwd, row.deliveryWorkspaceKey).draftRoot === receipt.root; }
    catch (_) { return false; }
  }
  async function saved(id, options = {}, retry = null) {
    const { refresh: update = false, verify, preferRecorded = false, onlyUpgrade = false,
      continuationPreview = false, waitForTranscript = false, freshNativeRead = false, allowUndispatchedTail = continuationPreview,
      onStoredBody, allowOversizedPrefix = false, recoveredInputs, piDisplayRanges, updateCatalog = true } = options;
    const row = await resolve(id);
    if (retry) retry.check(row);
    if (!row || row.deleted || row.cached) return null;
    const check = readGuard(row, verify); check();
    const priorBody = await store.deviceHistory(row.id, { preview: options.previewImages === true });
    check(priorBody?.historyProtection ? { historyProtection: priorBody.historyProtection } : undefined);
    let data = priorBody;
    if (data?.snapshot?.messages && data.digest) indexedMessages.set(data.snapshot.messages, data.digest);
    // This freshly decoded SQLite result is private to the caller. A local
    // preview can retain it only after all native/ledger checks agree.
    onStoredBody?.(priorBody);
    // Until its first real execution, this isolated segment has only a proven
    // public prefix. There is no native archive to probe or private alias to follow.
    if (data?.requirementOrdinarySeed && require('./requirement-partitions.cjs').read(app, row.id)?.ordinaryId === row.id &&
        !require('./runtime-segments').read(app, row.id)) return data;
    if (onlyUpgrade && !data?.localArtifactHistory) {
      if (data?.digest) await store.markArchiveReviewed(row.id, data.digest);
      return data;
    }
    const shared = requiresNativeEvidence(row);
    if (shared) await native.probe({ app, session, row, guard: check });
    if (row.deviceTransferId && data?.imported?.transferId !== row.deviceTransferId)
      throw Object.assign(Error('交接历史尚未完整接收，请先完成迁移'), { code: 'HISTORY_IMPORT_PENDING' });
    data = await restoreArchiveReceipts(row, data, check);
    let dialogue = [], transcriptError, inspected = false;
    async function readDialogue() {
      if (inspected || !usesDeviceDialogue(check.evidence())) return;
      inspected = true;
      try { dialogue = await store.conversationTranscript(row.id, { includeDraftState: true }); }
      catch (error) {
        if (error.code !== 'TRANSCRIPT_CHECKSUM_MISMATCH') throw error;
        transcriptError = error;
      }
      check();
    }
    if (preferRecorded && !shared && !verify) await readDialogue();
    const local = !row.deviceTransferId && !data?.imported && !data?.historyProtection;
    const checkLocalArtifacts = local && allowsArtifacts(check.evidence());
    const checkLocalTail = local && allowUndispatchedTail && (!preferRecorded || dialogue.at(-1)?.role === 'user') &&
      !shared && !verify && usesDeviceDialogue(check.evidence());
    const canRecheck = !retry && (continuationPreview || waitForTranscript) && local && !shared && usesDeviceDialogue(check.evidence());
    const manifest = (canRecheck || checkLocalTail || checkLocalArtifacts && !data?.localPiOriginReviewed)
      ? require('./runtime-segments').read(app, row.id) : null;
    // Recheck old Pi receipts once: a complete dialogue can still have frozen
    // an intermediate write before the turn's final shell appends.
    const pendingArtifacts = checkLocalArtifacts && data?.localArtifactsPending;
    const legacyPi = checkLocalArtifacts &&
      (piArtifacts.needsHtmlUpgrade(data) || piArtifacts.needsContinuationRepair(data, row.id) ||
      !row.deliveryWorkspaceKey && data?.coverage?.sources?.some(source => source.id === row.id &&
        source.adapterId === 'pi' && !(source.artifactEvidenceVersion >= 3)) ||
        !data?.localPiOriginReviewed && native.retiredPiOrigin(manifest));
    const legacyRunner = local && !shared && data?.coverage?.sources?.some(source =>
      source.adapterId !== 'pi' && !source.dormant && !source.requirementPresentation &&
      (!source.userBadgesVersion || !source.planStatusVersion));
    const checkTail = checkLocalTail && manifest && !manifest.deviceShared && !manifest.deviceTransferId &&
      (manifest.active?.started === false || manifest.historyRecovery?.transcriptTail);
    const recorded = preferRecorded && dialogue.length && (checkTail || continuationPreview) ? withTranscript(data, dialogue) : null;
    const verifyTail = checkTail && (recorded?.unconfirmedUserTail || !data?.snapshot && dialogue.at(-1)?.role === 'user' ||
      manifest?.historyRecovery?.transcriptTail && recorded && recorded !== data);
    // Displayed messages and tool receipts can reach the native journal after
    // the SQLite checkpoint. Recheck outstanding evidence before enabling a new turn.
    const verifyReceipts = continuationPreview && (hasUnresolvedTools(data) || data?.localBusyRunnerIds?.length);
    const localDisplay = preferRecorded && !shared && !verify && dialogue.length > 0 &&
      !verifyTail && !pendingArtifacts && !legacyPi && !legacyRunner && (!continuationPreview || recorded?.coverage?.complete && !verifyReceipts);
    // A dormant source certifies absence only at the time of its probe. It
    // cannot stand in for an independently archived turn on a later resume.
    const hadDormantSegment = data?.coverage?.sources?.some(source => source.dormant);
    let refreshed = false;
    if (!onlyUpgrade && !localDisplay && (update || pendingArtifacts || legacyPi || legacyRunner || !data || !data.coverage?.complete ||
        verifyReceipts || hadDormantSegment || transcriptError)) {
      try {
        // Continuation and export must sample admission after the user's request.
        // A shared background read can predate an Agent switch or a queued turn.
        data = await refresh(row.id, {
          verify: freshNativeRead || checkTail || verifyReceipts ? check : verify, allowOversizedPrefix, updateCatalog,
          checkSource: retry?.check,
          idlePi: continuationPreview && manifest?.active?.adapterId === 'pi' && manifest.active.started === false
            ? session.findBySessionId?.(row.id) : options.idlePi,
        }, priorBody?.deferredHistoryImages ? undefined : priorBody);
        refreshed = true;
        if (checkTail || continuationPreview) inspected = false;
      }
      catch (error) {
        if (error.historyAccessFailure || error.code === 'HISTORY_CONCURRENT_UPDATE') throw error;
        if (error.history && ['NATIVE_SEGMENT_UNAVAILABLE', 'RUNNER_HISTORY_BUSY', 'HISTORY_TOO_LARGE'].includes(error.code)) {
          // Render the longest verified prefix without saving it over a complete
          // independent replica. Every execution path still checks coverage.
          const prefix = error.history;
          if (!data?.snapshot) data = prefix;
          else if (data.snapshot.messages.length > prefix.snapshot.messages.length ||
              (data.snapshot.messages.length === prefix.snapshot.messages.length && data.snapshot.tools.length >= prefix.snapshot.tools.length))
            data = { ...data, coverage: { ...data.coverage, complete: false } };
          else {
            // Retain the stored artifact generation only when its message positions still
            // identify the same turns. Authorization checks its stored digest at use time.
            const sameTurns = data.digest && data.coverage?.complete && data.localArtifactHistory &&
              data.snapshot.messages.every((message, index) =>
                JSON.stringify(message) === JSON.stringify(prefix.snapshot.messages[index]));
            data = { ...prefix, ...(sameTurns ? { digest: data.digest, localArtifactHistory: data.localArtifactHistory,
              imported: data.imported } : {}), ...(data.historyProtection ? { historyProtection: data.historyProtection } : {}) };
          }
          if (prefix.historyProtection) data = { ...data, historyProtection: prefix.historyProtection };
          if (prefix.localBusyRunnerIds?.length) data = { ...data, localBusyRunnerIds: prefix.localBusyRunnerIds };
        }
        if (!data) await readDialogue();
        if (!data && transcriptError && error.code === 'NATIVE_HISTORY_MISSING') throw transcriptError;
        if (updateCatalog && !data && !dialogue.length && error.code === 'NATIVE_HISTORY_MISSING') {
          await register([{ ...row, historyContentState: 'missing' }]); check();
        }
        if (!data && (!dialogue.length || !['NATIVE_HISTORY_MISSING', 'NATIVE_HISTORY_UNAVAILABLE',
          'NATIVE_HISTORY_CHANGED'].includes(error.code))) throw error;
        if (error.code === 'NATIVE_HISTORY_DIVERGED') {
          data = await store.deviceHistory(row.id);
          check(data?.historyProtection ? { historyProtection: data.historyProtection } : undefined);
          if (!data) throw error;
        }
        // Reading an independent copy does not grant permission to resume an
        // unavailable native runtime. Continuation performs its own strict probe.
        data = { ...data, nativeReadError: require('./unstarted-pi-recovery.cjs').carry(error, {
          code: error.code || 'NATIVE_HISTORY_UNAVAILABLE', reason: error.message }) };
      }
    }
    // Legacy replicas can outlive the native CLI journal. Upgrade only their
    // already-verified file identities while the original workspace exists.
    // Text coverage is independent from same-session file receipts. A partial
    // transcript may still own an intact document in the original directory.
    const receipts = data?.localArtifactHistory;
    const localReceipts = receipts?.items?.length && !row.deviceTransferId &&
      [...receipts.items, ...(receipts.resources || [])].every(item => item.source?.sessionId === row.id);
    if (data?.digest && (data.coverage?.complete || localReceipts) && archive.needsBackup(receipts) && !data.imported && !data.historyProtection &&
        allowsArtifacts(check.evidence()) && await canBackfill(row, receipts)) {
      // A partial native read can temporarily change the displayed messages and
      // coverage. Attach the backup to the committed body that owns its receipts.
      const committed = await store.deviceHistory(row.id);
      check();
      if (committed?.digest !== data.digest) throw Object.assign(Error('历史记录已变化，请重新读取'), { code: 'HISTORY_CONCURRENT_UPDATE' });
      const { digest: oldDigest, savedAt, ...body } = committed;
      const prior = body.localArtifactHistory, profile = app.getPath('userData');
      const updated = await archive.preserve(profile, row.id, prior, prior, check, { pinLegacyDeliveries: true })
        .catch(error => { if (error.historyAccessFailure) throw error; return null; });
      if (updated) {
        let result;
        try {
          check();
          result = await store.saveDeviceHistory(row.id, { ...body, localArtifactHistory: updated }, { expectedRevision: row.replicaRevision,
            expectedTransferId: row.deviceTransferId || '', expectedHistoryDigest: oldDigest });
        } finally {
          await archive.retire(profile, row.id, prior.archive, updated.archive, !!result?.ok).catch(() => {});
        }
        if (!result.ok) throw Object.assign(Error('历史记录已变化，请重新读取'), { code: 'HISTORY_CONCURRENT_UPDATE' });
        const snapshot = data.deferredHistoryImages ? { ...data.snapshot,
          tools: data.snapshot.tools.map(tool => tool?.detailsDeferred && tool.detailVersion === oldDigest
            ? { ...tool, detailVersion: result.digest } : tool) } : data.snapshot;
        data = { ...data, snapshot, localArtifactHistory: updated, digest: result.digest };
        check();
        artifactsChanged(row.id, prior, updated);
      }
      check();
    }
    if (onlyUpgrade) {
      if (data?.digest && !archive.needsBackup(data.localArtifactHistory)) await store.markArchiveReviewed(row.id, data.digest);
      return data;
    }
    if (localDisplay && update) schedule([row], { includeSaved: true });
    if (data?.nativeConflict) data = { ...data, nativeReadError: data.nativeConflict };
    if (data?.localBusyRunnerIds?.length) data = { ...data, nativeReadError: { code: 'RUNNER_HISTORY_BUSY',
      reason: '原执行段仍在运行或尚未确认结束。可以查看历史，确认结束后再继续。' } };
    check(data?.historyProtection ? { historyProtection: data.historyProtection } : undefined);
    await readDialogue();
    if (retry) {
      retry.check(await resolve(row.id));
      if (!transcriptError && !isDeepStrictEqual(retry.dialogue, dialogue)) throw historyChanged();
    }
    if (data?.snapshot && Array.isArray(data.coverage?.sources) && data.coverage.sources.length) {
      const indexed = indexedMessages.get(data.snapshot.messages);
      data = { ...data, snapshot: require('./native-agent-source.cjs').restoreRunnerSources(data.snapshot, data.coverage.sources) };
      if (indexed) indexedMessages.set(data.snapshot.messages, indexed);
    }
    if (data && transcriptError) return { ...data, coverage: { ...data.coverage, complete: false },
      nativeReadError: { code: transcriptError.code, reason: '设备对话记录校验失败，已显示可读取的执行记录' } };
    if (!dialogue.length || !usesDeviceDialogue(check.evidence()) || localDisplay && recorded?.coverage?.complete) return data;
    const combined = withTranscript(data, dialogue, recoveredInputs, piDisplayRanges);
    // A native journal can advance independently of SQLite. Let a new preview
    // show the extra turn, but do not send from the older preview in that case.
    if (retry && waitForTranscript && combined === data) {
      const users = entries => entries.filter(entry => entry.role === 'user').length;
      if (users(conversationTranscriptEntries(data.snapshot.messages)) > users(dialogue)) throw historyChanged();
    }
    // A completed renderer reply can reach SQLite just before the native journal.
    // Only retry a verified prefix. Never turn a mismatched turn, an unconfirmed
    // input or a partial/failed native read into authority to start a new turn.
    if (canRecheck && refreshed && combined?.transcriptAhead && data?.coverage?.complete &&
        !data.nativeReadError && !data.nativeConflict && !data.imported && !data.historyProtection &&
        !hasUnresolvedTools(data) && dialogue.at(-1)?.role === 'assistant' && dialogue.at(-1).done !== false) {
      const segments = require('./runtime-segments');
      const current = latest => {
        check();
        if (!latest || latest.deleted || latest.cached || latest.cloud || latest.id !== row.id ||
            latest.replicaRevision !== row.replicaRevision || latest.deviceTransferId !== row.deviceTransferId ||
            latest.path !== row.path || latest.cwd !== row.cwd || latest.deliveryWorkspaceKey !== row.deliveryWorkspaceKey ||
            latest.adapterId !== row.adapterId || !usesDeviceDialogue(latest) || requiresNativeEvidence(latest) ||
            segments.read(app, row.id) !== manifest) throw historyChanged();
      };
      await new Promise(resolve => setTimeout(resolve, JOURNAL_RECHECK_DELAY_MS));
      check();
      // The second read owns its own native probe and recovery metadata.
      recoveredInputs?.clear();
      if (piDisplayRanges) piDisplayRanges.length = 0;
      return saved(row.id, { ...options, refresh: true, preferRecorded: false, freshNativeRead: true },
        { check: current, dialogue });
    }
    if (!combined?.unconfirmedUserTail || !refreshed || !checkTail || !data?.coverage?.complete ||
        data.nativeReadError || data.historyProtection || data.imported || hasUnresolvedTools(data) || manifest.active?.started !== false ||
        require('./runtime-segments').read(app, row.id) !== manifest) return combined;
    const last = data.coverage.sources?.at(-1);
    if (!last?.dormant || last.id !== manifest.active.sessionId || last.adapterId !== manifest.active.adapterId) return combined;
    try { authorize(check.evidence()); } catch { return combined; }
    const marker = require('./conversation-transcript.cjs').recoveryTail(dialogue, data.snapshot.messages);
    if (!marker) return combined;
    const prior = manifest.historyRecovery?.transcriptTail;
    if (manifest.deviceHistoryComplete && prior && (prior.digest === marker.digest || prior.prefixDigest === marker.prefixDigest)) {
      if (prior.digest !== marker.digest || prior.prefixDigest !== marker.prefixDigest ||
          !await native.retiredTailAbsent(app, runtime, manifest.segments, prior.sourceId, check))
        return combined;
      if (require('./runtime-segments').read(app, row.id) !== manifest) return combined;
      marker.sourceId = prior.sourceId;
    } else marker.sourceId = last.id;
    return { ...data, coverage: { ...data.coverage, complete: false },
      pendingUserTail: { text: dialogue.at(-1).text, marker } };
  }
  async function attachments(snapshot) {
    const values = [];
    for (const message of snapshot.messages || []) for (const item of message.attachments || []) {
      const value = { ...item };
      if (typeof item.path === 'string' && item.path) {
        try { const stat = await fs.stat(item.path); value.availability = stat.isFile() ? 'available' : 'unavailable'; }
        catch (error) { value.availability = error.code === 'ENOENT' ? 'missing' : 'unavailable'; }
      } else value.availability = item.availability || 'unrecorded';
      values.push(value);
    }
    return values;
  }
  async function transferSources(id, ref) {
    const row = await resolve(id);
    if (!row || row.cached || row.cloud || row.deleted) throw Error('没有可迁移的本机会话');
    authorize(row);
    const check = readGuard(row), data = await saved(id, { verify: check });
    check(data?.historyProtection ? { historyProtection: data.historyProtection } : undefined);
    authorize(check.evidence());
    const sources = require('./device-transfer-sources.cjs');
    const authorized = !data?.historyProtection && (locallyReceivedArtifacts(row, data) ||
      !data?.imported && allowsArtifacts(check.evidence()));
    const files = authorized && data?.localArtifactHistory
      ? sources.artifactFiles(app.getPath('userData'), id, data.localArtifactHistory) : [];
    files.push(...await sources.inputFiles(workRoot?.(), ref, data?.snapshot, { app, row }));
    check();
    return files;
  }
  async function exportPortable(id) {
    const row = await resolve(id);
    if (!row || row.deleted || row.cached) throw Error('没有可迁移的本机会话');
    authorize(row);
    const check = guard(row), data = await saved(row.id, { refresh: true, freshNativeRead: true }); check();
    if (!data?.coverage?.complete) throw Error('本机历史尚未完整保存，无法迁移');
    assertSettled(data);
    if (data.nativeReadError && data.nativeReadError.code !== 'NATIVE_HISTORY_MISSING')
      throw Error('无法核验原生历史的最新状态，请稍后再迁移');
    const identity = identityOf();
    const references = await attachments(data.snapshot);
    for (const item of references) if (typeof item.path === 'string' && path.isAbsolute(item.path) && row.cwd) {
      const relative = path.relative(row.cwd, item.path);
      if (relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
        item.relativePath = relative.split(path.sep).join('/');
    }
    const bundle = { schema: SCHEMA, conversation: { ...metadata(row), ...replayedUsage(data.snapshot, row), creator: row.creator || {
      account: accountId(identity), hub: identity?.hub } }, snapshot: native.publicSnapshot(data.snapshot),
      coverage: data.coverage, attachments: references };
    check();
    if (Buffer.byteLength(JSON.stringify(bundle)) > native.MAX_BYTES) throw Error('历史超过完整迁移上限');
    return { ...bundle, sha256: digest(bundle) };
  }
  async function importPortable(bundle, { identity, cwd, transferId, files = [], predecessor, assertCurrent = () => {} } = {}) {
    await assertCurrent();
    if (!bundle || bundle.schema !== SCHEMA || !bundle.coverage?.complete || !bundle.conversation?.id ||
        !Array.isArray(bundle.snapshot?.messages) || !Array.isArray(bundle.snapshot?.tools) ||
        !transferId || typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw Error('设备历史交接内容无效');
    const { sha256, ...body } = bundle;
    if (digest(body) !== sha256 || Buffer.byteLength(JSON.stringify(bundle)) > native.MAX_BYTES) throw Error('设备历史交接校验失败');
    if (bundle.snapshot.messages.some(message => !message || !['user', 'assistant'].includes(message.role)) ||
        !Array.isArray(files) || files.length > 4000) throw Error('设备历史消息或文件清单无效');
    const owner = bundle.conversation.creator;
    if (!owner || owner.account !== accountId(identity) || owner.hub !== identity?.hub) throw Error('交接会话不属于当前账号或服务');
    const workOwner = require('../platform-connections/runtime.cjs').scope(identity);
    const ownerGuard = guard({ ...bundle.conversation, cwd, workOwner });
    const current = async () => { await assertCurrent(); ownerGuard(); };
    await current();
    if (!(await fs.stat(cwd)).isDirectory()) throw Error('交接工作目录不可用');
    await current();
    const indexed = await store.get(bundle.conversation.id); await current();
    const old = indexed || await resolve(bundle.conversation.id); await current();
    if (old && !old.deleted && old.deviceTransferId === transferId && old.deviceTransferDigest === sha256) {
      const saved = await store.deviceHistory(old.id); await current();
      if (saved?.imported?.transferId === transferId && saved.imported.sha256 === sha256)
        return { ok: true, id: old.id, revision: old.revision, unchanged: true };
    }
    let expectedHistoryDigest;
    if (old && (old.deleted || old.deviceTransferId !== transferId || old.deviceTransferDigest !== sha256)) {
      const saved = await store.deviceHistory(old.id); await current();
      if (old.deleted || !predecessor || !predecessor.transferId || old.deviceTransferId && predecessor.transferId !== old.deviceTransferId ||
          !require('./device-transfer-receipt.cjs').matchesHistory(predecessor, old, saved) || session.findBySessionId?.(old.id)?.inFlight?.())
        throw Error('目标设备已存在同名会话或删除记录，不能覆盖');
      expectedHistoryDigest = saved.digest;
    }
    const approved = new Map(), attachmentPaths = new Map(), received = [];
    for (const file of files) {
      require('./portable-workspace').portablePath(file.path);
      if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > native.MAX_BYTES ||
          !/^[a-f0-9]{64}$/.test(file.sha256)) throw Error('交接文件清单无效');
      const target = path.join(cwd, ...file.path.split('/'));
      require('../plugin-resources').assertNoLinks(cwd, target);
      const bytes = await fs.readFile(target); await current();
      if (bytes.length !== file.size || crypto.createHash('sha256').update(bytes).digest('hex') !== file.sha256)
        throw Error('交接文件校验失败');
      approved.set(file.path, target);
      if (file.artifact === true) received.push({ action: 'created', path: file.path,
        after: { exists: true, path: file.path, size: file.size, hash: file.sha256 } });
      if (typeof file.attachmentKey === 'string' && /^[a-f0-9]{64}$/.test(file.attachmentKey) &&
          file.path.startsWith('conversation-inputs/' + file.attachmentKey.slice(0, 16) + '/'))
        attachmentPaths.set(file.attachmentKey, target);
    }
    const mapped = new Map((bundle.attachments || []).filter(item => item.relativePath && approved.has(item.relativePath))
      .map(item => [item.path, approved.get(item.relativePath)]));
    const snapshot = native.publicSnapshot(bundle.snapshot);
    const cleanReference = value => {
      if (!value || typeof value !== 'object') return;
      for (const [key, item] of Object.entries(value)) {
        if (key === 'toolCall' || key === 'historyTools') continue;
        if (['previewRef', 'path', 'filePath', 'file_path', 'sourcePath', 'localPath', 'outputPath'].includes(key) ||
            ['url', 'src', 'href', 'previewUrl'].includes(key) && typeof item === 'string' &&
            (!/^(?:https?:\/\/|data:image\/)/i.test(item) || /^[a-z]:[\\/]/i.test(item) || path.isAbsolute(item))) {
          if (key === 'path' && mapped.has(item)) { value.path = mapped.get(item); value.availability = 'available'; }
          else { delete value[key]; value.availability = 'missing'; }
        } else if (item && typeof item === 'object') cleanReference(item);
      }
      if (typeof value.path === 'string' && [...approved.values()].includes(value.path)) value.availability = 'available';
    };
    // Tool arguments/results remain historical evidence. Only structured
    // message media may acquire a path, through the verified file manifest.
    const attachmentContract = require('../pi-session/attachment-contract');
    for (const message of snapshot.messages) {
      const inputs = (message.role === 'user' ? message.attachments || [] : []).map(item => {
        const key = typeof item.previewRef === 'string' && crypto.createHash('sha256').update(item.previewRef).digest('hex');
        if (key && attachmentPaths.has(key)) return attachmentPaths.get(key);
        if (item.path && attachmentContract.previewPath(item.previewRef) === item.path) return mapped.get(item.path);
      });
      cleanReference(message);
      inputs.forEach((target, index) => {
        if (target) Object.assign(message.attachments[index], { path: target, availability: 'available',
          previewRef: attachmentContract.previewRef(target) });
      });
    }
    await current();
    const [row] = await register([{ ...metadata(bundle.conversation), cwd, cached: false, cloud: false, deliveryWorkspaceKey: null,
      deviceHistory: true, deviceTransferId: transferId, deviceTransferDigest: sha256,
      workOwner, creator: { account: accountId(identity), hub: identity.hub }, historyAliasIds: [] }],
      { expectedRevision: old?.revision, expectedAbsent: !old, expectedHistoryDigest });
    await current();
    if (!row || row.deleted || row.deviceTransferId !== transferId || row.deviceTransferDigest !== sha256)
      throw Error('目标会话在接收期间已变化，请重新核对');
    const check = guard(row); check();
    const data = { snapshot, coverage: bundle.coverage,
      imported: { transferId, sha256 }, historyRecovery: { mode: 'device-history', nativeArchiveMissing: true } };
    if (received.length) {
      // Reclassify verified bytes in the receiving workspace. The sender's file
      // paths, preview capabilities, archive stamps and package actions are never imported.
      const captured = await require('./device-history-artifacts.cjs').capture({
        row, verifiedTransfer: true, journal: { cwd: await fs.realpath(cwd), turnId: transferId, files: received } });
      await current();
      if (captured) data.localArtifactHistory = {
        ...await archive.preserve(app.getPath('userData'), row.id, captured, null, check), transferId };
    }
    await current();
    const result = await store.saveDeviceHistory(row.id, data, { expectedRevision: row.replicaRevision,
      expectedTransferId: transferId }); check(); await current();
    if (!result.ok) throw Error('目标历史状态已变化');
    return { ok: true, id: row.id, revision: row.revision };
  }
  const executionsIdle = ids => session.historyExecutionsIdle?.(ids);
  async function retiredToolSources(row, data) {
    if (!data?.coverage?.complete || !data.coverage.unresolvedTools?.length || data.nativeConflict ||
        data.historyProtection || data.imported || row.deviceTransferId || row.cached || row.deleted ||
        requiresNativeEvidence(row) || !usesDeviceDialogue(row)) return null;
    const check = guard(row), record = require('./runtime-segments').read(app, row.id);
    if (data.nativeReadError && !require('./unstarted-pi-recovery.cjs').covers(data.nativeReadError, record)) return null;
    if (!row.cwd || record && (record.deviceShared || record.deviceTransferId || !record.cwd ||
        path.relative(record.cwd, row.cwd))) return null;
    // Without a switch manifest the evidence must come from this chat's own native journal.
    if (!record && (!['pi', 'codex', 'codex-harness'].includes(row.adapterId) || data.coverage.sources.length !== 1 ||
        data.coverage.sources[0].id !== row.id || data.coverage.sources[0].adapterId !== row.adapterId ||
        data.coverage.sources[0].dormant)) return null;
    try {
      authorize(row);
      require('./runtime-segments').assertOwner(app, record, identityOf());
    } catch { check(); return null; }
    const retired = require('./retired-tool-continuation.cjs');
    const scope = record || { id: row.id, cwd: row.cwd, segments: [], active: { sessionId: row.id, adapterId: row.adapterId } };
    const sources = retired.sourcesFor(scope, data);
    if (sources) {
      const verified = await retired.idle(app, runtime, executionsIdle, scope, sources, check, record);
      return verified ? { retiredRunnerSources: verified } : null;
    }
    const pi = require('./retired-pi-continuation.cjs');
    const piSources = pi.sourcesFor(record, data, row);
    if (piSources && await pi.idle({ app, session, runtime, row, record, sources: piSources, guard: check }))
      return { retiredPiSources: piSources };
    return null;
  }
  async function verifyRetiredToolSend(id, nativeId, sources) {
    const row = await resolve(id), record = require('./runtime-segments').read(app, id);
    if (Array.isArray(sources) && sources.length && row && !row.cached && !row.deleted && !row.deviceTransferId && !row.historyProtection &&
        usesDeviceDialogue(row) && !requiresNativeEvidence(row) && record && !record.deviceShared &&
        !record.deviceTransferId && record.active.sessionId === nativeId && row.cwd && record.cwd &&
        !path.relative(record.cwd, row.cwd)) {
      authorize(row);
      require('./runtime-segments').assertOwner(app, record, identityOf());
      // The initial send guard can predate another runtime switch. Keep
      // every source it verified and include any segments retired since.
      const known = new Set(sources.map(source => source.id));
      const tools = require('./retired-tool-continuation.cjs');
      const retired = [...sources, ...tools.savedSources(record.historyRecovery).filter(source => !known.has(source.id))];
      const runnerSources = retired.filter(source => source.adapterId !== 'pi');
      const piSources = retired.filter(source => source.adapterId === 'pi');
      const check = guard(row);
      if (!retired.some(source => source.id === nativeId && tools.requiresFreshSegment(source)) &&
          !runnerSources.some(source => source.backgroundCommands && !source.backgroundCommands.binding) &&
          (!runnerSources.length || await tools.idle(app, runtime, executionsIdle, record, runnerSources, check)) &&
          (!piSources.length || await require('./retired-pi-continuation.cjs').idle({
            app, session, runtime, row, record, sources: piSources, guard: check }))) return;
    }
    throw Object.assign(Error('无法确认原执行段已空闲，请重新打开历史后再发送。'), { code: 'HISTORY_UNRESOLVED_TOOLS' });
  }
  async function checkpointRetiringRunner(id, nativeId, checkpointIdle = executionsIdle) {
    const manifests = require('./runtime-segments');
    const record = manifests.read(app, id);
    const changed = () => Error('无法核验当前执行段的原始记录，请稍后再切换 Agent');
    if (!record?.deviceHistoryComplete || record.deviceShared || record.deviceTransferId ||
        !record.historyRecovery?.retiredRunnerSources?.length || record.active.sessionId !== nativeId ||
        record.active.adapterId === 'pi') throw changed();
    const data = await refresh(id, { verify(row) {
      if (row.cached || row.deleted || row.deviceTransferId || !usesDeviceDialogue(row) ||
          requiresNativeEvidence(row) || !row.cwd || !record.cwd || path.relative(record.cwd, row.cwd)) throw changed();
      authorize(row);
    } });
    if (manifests.read(app, id) !== record || !data?.coverage?.complete || data.nativeConflict ||
        data.imported || data.historyProtection || data.coverage.sources.length !== 1 ||
        data.coverage.sources[0].id !== nativeId) throw changed();
    manifests.assertOwner(app, record, identityOf());
    // A restored manifest freezes its prefix. The next read can replay only
    // the new active segment, so carry this authenticated cursor into the switch.
    const retired = require('./retired-tool-continuation.cjs');
    const sources = retired.sourcesFor(record, data);
    if (!sources) throw changed();
    if (sources.some(source => source.backgroundCommands && !source.backgroundCommands.binding)) {
      const verified = await retired.idle(app, runtime, checkpointIdle, record, sources, guard(await resolve(id)));
      if (!verified) throw changed();
      return verified;
    }
    return sources;
  }
  async function prepareContinuation(id, { refresh = false, allowUndispatchedTail = false, allowRetiredTools = false, expectedPendingUserDigest, idlePi } = {}) {
    const row = await resolve(id);
    if (!row || row.deleted || row.cached) throw Error('这条历史不能继续执行');
    authorizeContinuation(row);
    // Native opening can request recovery without an explicit refresh after
    // finding a missing Pi archive. A cached prefix cannot certify that allocation.
    const manifest = refresh ? null : require('./runtime-segments').read(app, row.id, true);
    const recheck = refresh || require('./unstarted-pi-recovery.cjs').applies(manifest);
    const recoveredInputs = new Map(), piDisplayRanges = [];
    const check = guard(row), data = await saved(row.id, { refresh: recheck, freshNativeRead: true, idlePi,
      waitForTranscript: refresh && (expectedPendingUserDigest === null || expectedPendingUserDigest === undefined),
      allowUndispatchedTail: refresh && allowUndispatchedTail, recoveredInputs, piDisplayRanges }); check();
    // Desktop sends bind to the state shown when the user chose to continue.
    // An admission that arrived since preview must not trigger a second dispatch.
    if (expectedPendingUserDigest !== undefined && expectedPendingUserDigest !== (data?.pendingUserTail?.marker.digest ?? null))
      throw pendingTailChanged();
    if (data?.nativeReadError?.code === 'RUNNER_HISTORY_BUSY')
      throw Object.assign(Error(data.nativeReadError.reason), { code: data.nativeReadError.code });
    if (!data?.coverage?.complete && !(refresh && allowUndispatchedTail && data?.pendingUserTail))
      throw Object.assign(Error(incompleteReason(data)), { code: 'HISTORY_INCOMPLETE' });
    if (data.nativeReadError && data.nativeReadError.code !== 'NATIVE_HISTORY_MISSING')
      throw Object.assign(Error(data.nativeReadError.reason), { code: data.nativeReadError.code });
    const retired = refresh && allowRetiredTools && await retiredToolSources(row, data);
    if (!retired) assertSettled(data);
    const verified = mergeNativeEvidence(row, data.historyProtection ? { historyProtection: data.historyProtection } : undefined);
    const references = await attachments(data.snapshot);
    check();
    authorizeContinuation(verified);
    const nativeArchiveMissing = !refresh || data.nativeReadError?.code === 'NATIVE_HISTORY_MISSING' ||
      Boolean(data.imported && data.historyRecovery?.nativeArchiveMissing);
    const prefix = native.publicSnapshot(data.snapshot);
    // A continued handle will append to the original dialogue checksum chain. Restore
    // its verified user spelling in the public prefix, keeping the native archive intact.
    if (data.coverage?.complete && !data.pendingUserTail) {
      for (const [index, text] of recoveredInputs) prefix.messages[index].text = text;
    }
    return require('./unstarted-pi-recovery.cjs').carry(data.nativeReadError, { row: verified, prefix,
      ...(data.localArtifactHistory && !data.historyProtection && (locallyReceivedArtifacts(row, data) || !data.imported && allowsArtifacts(verified))
        ? { artifactHistory: data.localArtifactHistory } : {}), historyRecovery: { mode: 'device-history',
      ...(data.coverage?.complete && piDisplayRanges.length ? { piDisplayRanges } : {}),
      ...(data.pendingUserTail ? { transcriptTail: data.pendingUserTail.marker } : {}),
      ...retired,
      nativeArchiveMissing, savedAt: data.savedAt || Date.now(), attachments: references } });
  }
  async function verifyRecoverySend(id, nativeId, marker) {
    const row = await resolve(id);
    if (!row || row.deleted || row.cached || row.deviceTransferId || !usesDeviceDialogue(row)) throw pendingTailChanged();
    authorize(row);
    const check = guard(row), read = () => require('./runtime-segments').read(app, id);
    const manifest = read();
    if (!manifest?.deviceHistoryComplete || manifest.deviceShared || manifest.deviceTransferId ||
        manifest.historyRecovery?.transcriptTail?.digest !== marker.digest ||
        manifest.active.sessionId !== nativeId || manifest.active.started !== false) throw pendingTailChanged();
    const parts = manifest.active.adapterId === 'pi' ? manifest.segments : [...manifest.segments, manifest.active];
    if (!await native.retiredTailAbsent(app, runtime, parts, marker.sourceId, check)) throw pendingTailChanged();
    check();
    if (await store.conversationTranscriptDigest(id) !== marker.digest || read() !== manifest) throw pendingTailChanged();
    check();
  }
  function schedule(rows, { includeSaved = false } = {}) {
    for (const row of rows) {
      if (row.cached || row.deleted || row.deviceHistory && !includeSaved || scheduled.has(row.id)) continue;
      scheduled.add(row.id);
      background = background.then(async () => {
        await new Promise(resolve => setImmediate(resolve));
        try { await saved(row.id, { refresh: true }); } catch (_) { /* Retain the archive and retry on an explicit read or later discovery. */ }
        finally { scheduled.delete(row.id); }
      });
    }
  }
  return { indexVersion: messages => indexedMessages.get(messages), captureTurn, refresh, saved, schedule, transferSources, exportPortable, importPortable, prepareContinuation, verifyRecoverySend,
    retiredToolSources, verifyRetiredToolSend, checkpointRetiringRunner,
    attachments: message => attachments({ messages: [message] }),
    async close() { await background; await Promise.allSettled([...pending.values(), ...writers.values()]); } };
}
module.exports = { create, SCHEMA, locallyReceivedArtifacts };
