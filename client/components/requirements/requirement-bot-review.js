/* Submit one formal review to the selected local runtime. Only Hub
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
  const mergeGate = '等待人工处理合并审批';
  const idle = '暂无分配给我的验收单';
  function blockedReason(task) {
    if (!task || task.archivedAt || task.status === 'cancel') return '验收已结束';
    if (task.issueDeliveryAwaitingMerge) return mergeGate;
    if (task.reviewedAt) return '验收已结束';
    if (task.canReview !== true) return idle;
    if (task.requirementStage !== 'reviewing' || String(task.reviewRequestId).startsWith('direct:')) return '请在需求详情手动验收';
    return key(task) ? '' : '验收单信息不完整，请刷新需求';
  }
  const eligible = task => !blockedReason(task);

  function idleReason(tasks) {
    const requirements = global.Requirements;
    const review = tasks.find(t => requirements.stage(t) === 'reviewing' && (t.issueDeliveryAwaitingMerge || t.canReview));
    if (review) return blockedReason(review);
    const unassigned = tasks.some(t => t.workRouting?.conversationTurn?.deliveryIssue?.code === 'review_unassigned' &&
      requirements.deliveryProgress(t)?.blocked);
    return unassigned ? '有交付尚未指定验收人' : idle;
  }

  async function failed(task, attempt) {
    const sessions = global.soduWorkAPI?.conversationSession || global.soduWorkAPI?.piSession;
    if (!sessions?.reviewFailed || !eligible(task) || !attempt?.sessionId || !attempt.submissionId) return false;
    try {
      return await sessions.reviewFailed({sessionId:attempt.sessionId, submissionId:attempt.submissionId,
        timelineRevision:attempt.timelineRevision, taskId:task.id, version:task.requirementVersion,
        approvalId:task.reviewRequestId, artifactId:task.reviewArtifactId}) === true;
    } catch { return false; }
  }
  async function start(task, current, adapterId, accessMode, pluginId, beforeOpen, retryOf) {
    const api = global.SoduWorkAPI, desktop = global.soduWorkAPI;
    const sessions = desktop?.conversationSession || desktop?.piSession;
    if (!api?.getAcceptanceContext || !sessions?.probe || !sessions.open || !sessions.send || !sessions.release)
      throw Error('当前客户端无法启动自动验收');
    if (!global.RequirementBots?.validAgent(adapterId))
      throw Error('请选择支持默认权限的验收底座');
    if (!current()) throw Error('验收设置已变化');
    let packet, health, plugins;
    try {
      [packet, health, plugins] = await Promise.all([
        api.getAcceptanceContext(task.id), sessions.probe(adapterId), global.RequirementBots.selectedPlugins(pluginId),
      ]);
    } catch (error) { return global.RequirementBots.readFailure(error); }
    if (!current()) throw Error('验收设置已变化');
    if (packet?.task?.issueDeliveryAwaitingMerge) throw Error(mergeGate);
    if (packet?.canDecide !== true) throw Error('当前验收未分配给你');
    if (packet.task?.id !== task.id || packet.approvalId !== task.reviewRequestId ||
        packet.artifactVersionId !== task.reviewArtifactId || packet.artifact?.id !== task.reviewArtifactId ||
        !Number.isSafeInteger(packet.requirementVersion) ||
        packet.requirementVersion < 1 || (task.requirementVersion && task.requirementVersion !== packet.requirementVersion) ||
        !/^[a-f0-9]{64}$/.test(packet.requirementTimelineRevision || ''))
      throw Error('待验收版本已变化，请刷新需求');
    if (packet.readiness?.requiresHumanConfirmation ||
        (packet.artifact.kind === 'manual' && packet.artifact.manifest?.manual === true))
      throw Error('请在需求详情手动验收');
    if (packet.readiness?.canApprove !== true) {
      const missing = packet.readiness?.blockers?.[0];
      throw Error(missing ? '缺少验收证据：' + missing : '交付证据不足');
    }
    if (!Array.isArray(packet.criteria) || !packet.criteria.length) throw Error('请先补充验收标准');
    if (!global.RequirementBots.available(adapterId, health, accessMode))
      throw Error(health?.reason || '所选验收底座不可用');
    if (retryOf && (packet.requirementTimelineRevision !== retryOf.timelineRevision ||
        !await failed(task, retryOf) || !current()))
      throw Error('上次验收状态已变化，请核对验收记录');

    // The bot has its own permissions and plugin. Never reuse the contributor's session or checkout.
    if (beforeOpen && !beforeOpen()) throw Error('验收设置已变化');
    const opened = await sessions.open({
      adapterId, accessMode, taskSession: true, taskRef: task.id,
      requirementBotMode: 'review', requirementBotPluginId: pluginId, requirementBotVersion: packet.requirementVersion,
      taskTitle: packet.task.title || task.title || '', acceptanceSession: true, acceptanceMode: 'auto',
      approvalId: packet.approvalId, acceptanceArtifactId: packet.artifactVersionId,
      acceptanceRequirementVersion: packet.requirementVersion, acceptanceTimelineRevision: packet.requirementTimelineRevision,
    });
    if (!opened?.ok || !opened.ref) throw Error(opened?.reason || '验收会话未能打开');
    try {
      const saved = opened.acceptanceSession;
      if (!current() || !opened.sessionId || opened.resumed || opened.attached || opened.adapterId !== adapterId ||
          opened.accessControl?.supported !== true || opened.snapshot?.accessPolicy?.mode !== accessMode ||
          saved?.acceptanceAdapterId !== adapterId ||
          saved?.taskRef !== task.id || saved.acceptanceMode !== 'auto' || saved.approvalId !== packet.approvalId ||
          saved.acceptanceArtifactId !== packet.artifactVersionId ||
          saved.acceptanceRequirementVersion !== packet.requirementVersion ||
          saved.acceptanceTimelineRevision !== packet.requirementTimelineRevision)
        throw Error('验收授权或交付版本已变化');
      const submissionId = global.crypto.randomUUID();
      const receipt = await sessions.send(opened.ref, '只核验本次固定交付，逐项给出依据。不得修改交付物、合并代码或发布。', [], {
        taskId: task.id, submissionId, skills: [], plugins,
        taskExecution: { acceptanceOnly: true, acceptanceMode: 'auto', approvalId: packet.approvalId },
      });
      if (!receipt?.ok || receipt.accepted !== true) throw Error(receipt?.reason || '自动验收未启动');
      return { ok: true, sessionId: opened.sessionId, submissionId, timelineRevision: packet.requirementTimelineRevision };
    } finally {
      // Release the renderer's attachment, not the active background turn.
      try { await sessions.release(opened.ref); } catch { /* The desktop may already have detached. */ }
    }
  }

  function run(task, { isCurrent = () => true, beforeOpen, adapterId = 'pi', accessMode = 'full', pluginId = '', retryOf } = {}) {
    const reason = blockedReason(task);
    if (reason) return Promise.resolve({ ok: false, reason });
    const id = key(task), generation = epoch;
    if (pending.has(id)) return pending.get(id);
    const current = () => generation === epoch && key(task) === id && eligible(task) && isCurrent();
    const job = start({ ...task }, current, adapterId, accessMode, pluginId, beforeOpen, retryOf)
      .catch(error => ({ ok: false, reason: error?.message || '自动验收未启动' }))
      .finally(() => { if (pending.get(id) === job) pending.delete(id); });
    pending.set(id, job);
    return job;
  }
  global.RequirementBotReview = { key, eligible, idleReason, failed, run };
})(window);
