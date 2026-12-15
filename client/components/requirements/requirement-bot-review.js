/* Submit one formal review to the existing Pi acceptance turn. Only Hub
 * records a decision. A successful send means the review has started. */
(function (global) {
  'use strict';
  const pending = new Map();
  const validId = value => typeof value === 'string' && !!value.trim();
  let epoch = 0;
  global.addEventListener?.('soduwork-data-scope-changed', () => { epoch++; pending.clear(); });

  function key(task) {
    if (!validId(task?.id) || !validId(task.reviewRequestId) || !validId(task.reviewArtifactId)) return '';
    return JSON.stringify([task.id, task.reviewRequestId, task.reviewArtifactId]);
  }
  function eligible(task) {
    return Boolean(key(task) && task.canReview === true && !task.reviewedAt && !task.archivedAt &&
      task.status !== 'cancel' && task.requirementStage === 'reviewing' && !task.issueDeliveryAwaitingMerge &&
      !task.reviewRequestId.startsWith('direct:'));
  }

  async function start(task, current) {
    const api = global.SoduWorkAPI, desktop = global.soduWorkAPI;
    const sessions = desktop?.conversationSession || desktop?.piSession;
    if (!api?.getAcceptanceContext || !sessions?.open || !sessions.send || !sessions.release || !desktop.accessPreferences?.get)
      throw Error('当前客户端无法启动自动验收');
    if (!current()) throw Error('验收设置已变化');
    const [packet, preference] = await Promise.all([api.getAcceptanceContext(task.id), desktop.accessPreferences.get()]);
    if (!current()) throw Error('验收设置已变化');
    if (packet?.canDecide !== true) throw Error('当前验收未分配给你');
    if (packet.task?.id !== task.id || packet.approvalId !== task.reviewRequestId ||
        packet.artifactVersionId !== task.reviewArtifactId || packet.artifact?.id !== task.reviewArtifactId ||
        packet.task.issueDeliveryAwaitingMerge || !Number.isSafeInteger(packet.requirementVersion) ||
        packet.requirementVersion < 1 || (task.requirementVersion && task.requirementVersion !== packet.requirementVersion) ||
        !/^[a-f0-9]{64}$/.test(packet.requirementTimelineRevision || ''))
      throw Error('待验收版本已变化，请刷新需求');
    if (packet.readiness?.requiresHumanConfirmation || packet.readiness?.canApprove !== true)
      throw Error('交付证据不足或需要人工验收');
    if (!Array.isArray(packet.criteria) || !packet.criteria.length) throw Error('请先补充验收标准');
    if (!preference?.ok || !['standard', 'full'].includes(preference.mode))
      throw Error('生成验收报告需要工作目录写入权限，请手动验收');

    // Never inherit an execution session, contributor checkout, plugin, or
    // full-access preference. Pi needs a scratch directory for its JSON report.
    const opened = await sessions.open({
      adapterId: 'pi', accessMode: 'standard', taskSession: true, taskRef: task.id,
      taskTitle: packet.task.title || task.title || '', acceptanceSession: true, acceptanceMode: 'auto',
      approvalId: packet.approvalId, acceptanceArtifactId: packet.artifactVersionId,
      acceptanceRequirementVersion: packet.requirementVersion, acceptanceTimelineRevision: packet.requirementTimelineRevision,
    });
    if (!opened?.ok || !opened.ref) throw Error(opened?.reason || '验收会话未能打开');
    try {
      const saved = opened.acceptanceSession;
      if (!current() || !opened.sessionId || opened.adapterId !== 'pi' || opened.snapshot?.accessPolicy?.mode !== 'standard' ||
          saved?.taskRef !== task.id || saved.acceptanceMode !== 'auto' || saved.approvalId !== packet.approvalId ||
          saved.acceptanceArtifactId !== packet.artifactVersionId ||
          saved.acceptanceRequirementVersion !== packet.requirementVersion ||
          saved.acceptanceTimelineRevision !== packet.requirementTimelineRevision)
        throw Error('验收授权或交付版本已变化');
      const receipt = await sessions.send(opened.ref, '只核验本次固定交付，逐项给出依据。不得修改交付物、合并代码或发布。', [], {
        taskId: task.id, submissionId: global.crypto.randomUUID(), skills: [], plugins: [],
        taskExecution: { acceptanceOnly: true, acceptanceMode: 'auto', approvalId: packet.approvalId },
      });
      if (!receipt?.ok || receipt.accepted !== true) throw Error(receipt?.reason || '自动验收未启动');
      return { ok: true, sessionId: opened.sessionId };
    } finally {
      // Release the renderer's attachment, not the active background turn.
      try { await sessions.release(opened.ref); } catch { /* The desktop may already have detached. */ }
    }
  }

  function run(task, { isCurrent = () => true } = {}) {
    if (!eligible(task)) return Promise.resolve({ ok: false, reason: '没有可自动处理的验收单' });
    const id = key(task), generation = epoch;
    if (pending.has(id)) return pending.get(id);
    const current = () => generation === epoch && key(task) === id && eligible(task) && isCurrent();
    const job = start({ ...task }, current)
      .catch(error => ({ ok: false, reason: error?.message || '自动验收未启动' }))
      .finally(() => { if (pending.get(id) === job) pending.delete(id); });
    pending.set(id, job);
    return job;
  }
  global.RequirementBotReview = { key, eligible, run };
})(window);
