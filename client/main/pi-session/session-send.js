'use strict';

// State remains owned by the session; accessors keep async transitions live.
const sessionHelpers = require('./session-helpers');
const modelErrors = require('./model-errors');
const drawingDelivery = require('./drawing-delivery.cjs');
const creation = require('./creation-turn.cjs');
const pluginTurn = require('./plugin-turn');

function create(ctx) {
  let openingImagesRejected = false;
  const {
    _openTiming, _pluginIds, attachmentContract, attachments, finalAnswer,
    goalFinalizer, goalLoop, goalQuality, goalReview, goalToolStages,
    independentReview, runControl, sessionResources, skillTurn,
    stream, imageRouting, vision, visionContract,
  } = ctx.shared;
  const titleForTurn = value => {
    const text = String(value || '').trim();
    if (!text || !sessionHelpers.visibleTitleText(text).trim()) return '';
    return sessionHelpers.title({ firstMessage: text });
  };
  return {
    async send(text, turnAttachments, sendOptions) {
      const turn = sendOptions || {};
      let deliveryResult = null, selection, started = false;
      try {
        const queuedTurn = turn.fromQueue ? ctx.turnQueue.active() : null;
        const interrupted = () => Boolean(queuedTurn?.stopRequested);
        const rawText = String(text || '');
        if (!rawText.trim()) return { ok: false, reason: '空消息' };
        /* Resolve only when this turn really reaches the front of the queue.
           Resolving before enqueue would mint a ticket and temp config that the
           queued turn never owns or cleans up. */
        if (!turn.internal && !turn.fromQueue && (ctx.inFlight || ctx.turnQueue.size() || ctx.turnQueue.active() ||
            ctx.modelSelection.needsApply() || ctx.piSession.thinkingLevel !== ctx.thinkingChoice.level)) {
          const item = ctx._enqueueTurn(rawText, turnAttachments, { ...turn, ...ctx.modelSelection.captureTurn(turn) });
          if (!item) return { ok: false, reason: '这条需求已有一轮在执行或排队中，请等它完成后再发送新消息' };
          ctx._drainTurns();
          return item.completion;
        }
        // The composer clears its draft after send; the conversation keeps its
        // selection. Apply changes at execution time so queued/cancelled turns
        // cannot alter the active turn or capture an outdated selection.
        const requestedPluginIds = _pluginIds(Array.isArray(turn.pluginIds)
          ? turn.pluginIds : (turn.plugins || []).map((item) => item && item.pluginId));
        // The host marks its accepted snapshot of an implicit selection. Renderer
        // options cannot supply this marker through the normalized IPC boundary.
        const inheritedPlugins = !requestedPluginIds.length || turn.inheritedPluginSelection === true;
        if (turn.clearPluginSelection === true) ctx.persistPluginSelection([]);
        let effectivePluginIds = turn.clearPluginSelection !== true && requestedPluginIds.length
          ? requestedPluginIds.slice() : ctx.activePluginIds.slice();
        const accessReady = await ctx.liveAccess.wait();
        ctx.skillSelectionFailure = null;
        if (interrupted()) return { ok: true, cancelled: true, manualStop: true };
        if (!accessReady.ok) return { ...accessReady, retrySafe: true };
        if (!turn.internal) {
          try { await ctx.accessChanges.apply(); }
          catch (error) { return { ok: false, retrySafe: true, reason: '权限变更未生效：' + String(error?.message || error) }; }
        }
        if (interrupted() || ctx.closed) return { ok: true, cancelled: true, manualStop: true };
        if (inheritedPlugins && effectivePluginIds.length && turn.clearPluginSelection !== true &&
            !turn.internal && !turn.controlled && !turn.taskId && !ctx.handle.taskRef && !ctx.handle.taskIds?.length &&
            !turn.goalMode && !ctx.goalEnabled && !ctx.goalVisible && ctx.opts.intent !== 'goal' &&
            turn.source !== 'automation' && !ctx.handle.appPluginId && !ctx.opts.appContext) {
          try {
            const retained = require('../personal-plugins').pruneUnavailableInherited(ctx.opts.app, effectivePluginIds);
            if (retained.length !== effectivePluginIds.length) ctx.persistPluginSelection(retained);
            effectivePluginIds = retained;
          } catch (error) {
            return { ok: false, failureKind: 'plugin-grant', retrySafe: true,
              reason: '插件没能在发送前完成授权：' + String(error?.message || error) };
          }
        }
        const rejected = creation.check(effectivePluginIds, turn, rawText);
        if (rejected) return rejected;
        const creating = creation.selected(effectivePluginIds);
        const imageChoice = turn.modelName === undefined ? ctx.modelSelection.capture() : turn.modelName;
        if (require('./image-model').imageChoice(imageChoice)) {
          if (ctx.opts.readOnly) return { ok: false, retrySafe: true, reason: '当前是只读会话，请切换为可读写权限后再生成图片' };
          if (effectivePluginIds.length || turn.skills?.length || (turnAttachments || []).length || turn.goalMode || ctx.goalVisible || ctx.handle.taskRef) {
            return { ok: false, retrySafe: true, reason: '当前选择了直接生图。请仅输入图片描述；使用插件或分析附件时，请切回对话模型。' };
          }
          ctx.inFlight = true;
          ctx.failedLastTurn = false;
          ctx.directModelController = new AbortController();
          runControl.resetTurn(ctx.run, true);
          ctx.displayTitle = ctx.displayTitle || titleForTurn(rawText);
          ctx.updatedAt = Date.now();
          try {
            await ctx.beginTurnJournal(turn);
            const result = await require('./image-turn').generate({ handle: ctx.handle, identity: ctx.identity, choice: imageChoice,
              text: rawText, submissionId: turn.submissionId, signal: ctx.directModelController.signal,
              push: ev => ctx.acc.push(ev), emit: ctx._emit, onLocalUsage: receipt => require('./image-generation-tool.cjs').recordUsage(ctx, receipt) });
            ctx.failedLastTurn = !result.ok;
            return (deliveryResult = result);
          } finally {
            runControl.finishTurn(ctx.run);
            await ctx.finishTurnJournal(deliveryResult);
            const capture = ctx._captureDirectDelivery(turn, deliveryResult);
            if (capture) await capture;
            ctx.directModelController = null; ctx.inFlight = false;
            ctx._emit({ kind: 'turn-finished' }); queueMicrotask(ctx._drainTurns);
          }
        }
        const ticket = await ctx.refreshModelTicketIfNeeded();
        if (!ticket.ok) {
          return { ok: false, notSent: true, failureKind: 'model-auth', phase: 'ticket',
              code: ticket.code || 'MODEL_TICKET_UNAVAILABLE', retrySafe: ticket.retryable !== false,
              reason: ticket.reason,
              ...require('../../core/token-quota').fields(ticket) };
        }
        if (ctx.resourceActivation.required()) {
          ctx.inFlight = true;
          let restored;
          _openTiming('resource-activate-start', ctx.openStarted);
          try { restored = await ctx.resourceActivation.ensure(interrupted); }
          finally { ctx.inFlight = false; ctx._emit({ kind: 'session-resources' }); }
          _openTiming('resource-activate-end', ctx.openStarted);
          if (restored.cancelled || interrupted() || ctx.closed) return { ok: true, cancelled: true, manualStop: true };
          if (!restored.ok) return { ...restored, snapshot: ctx._snapshot() };
        }
        if (!turn.internal && typeof ctx.opts.resolveEnabledSkills === 'function') {
          const cancelled = () => interrupted() || ctx.closed;
          try { await require('./live-skill-catalog.cjs').refresh(ctx, cancelled); }
          catch (error) {
            if (cancelled()) return { ok: true, cancelled: true, manualStop: true };
            ctx.skillSelectionFailure = skillTurn.failure(error); ctx.failedLastTurn = true;
            return { ...ctx.skillSelectionFailure, snapshot: ctx._snapshot() };
          }
          if (cancelled()) return { ok: true, cancelled: true, manualStop: true };
        }
        const selectedSkills = await skillTurn.prepare(ctx.opts, turn, ctx.sdk);
        if (interrupted() || ctx.closed) return { ok: true, cancelled: true, manualStop: true };
        if (!selectedSkills.ok) {
          ctx.skillSelectionFailure = selectedSkills; ctx.failedLastTurn = true;
          return { ...selectedSkills, snapshot: ctx._snapshot() };
        }
        selection = await pluginTurn.authorize(ctx.opts, turn, effectivePluginIds, {
          allowUnavailableApp: !turn.taskId && !ctx.handle.taskRef && !turn.goalMode &&
            !ctx.goalEnabled && !ctx.goalVisible && !(turnAttachments || []).length,
        });
        if (!selection.ok) return selection;
        const continuing = Boolean(turn.continuing);
        if (interrupted() || ctx.closed) return { ok: true, cancelled: true, manualStop: true };
        const internal = Boolean(turn.internal);
        if (!internal || !ctx.desktopControlScope) {
          ctx.desktopControlScope = 'pi:' + ctx.ref + ':' + require('node:crypto').randomUUID();
        }
        await require('../agent-runtime/process-context').current()?.synchronize(ctx.handle);
        if (!internal) {
          ctx.access?.broker.beginTurn();
          runControl.resetRecoveries(ctx.run);
        }
        const runAsGoal = typeof turn.goalMode === 'boolean'
          ? turn.goalMode : Boolean(ctx.goalEnabled && !ctx.limitRequest);
        ctx.goalCancelled = false;
        if (!internal) {
          ctx.displayTitle = ctx.displayTitle || titleForTurn(rawText);
          ctx.updatedAt = Date.now();
        }
        if (!runAsGoal) {
          ctx.goalEnabled = false;
          ctx.limitRequest = null;
          ctx.run.stopReason = '';
          ctx._endGoalTurn();
        }
        started = true;
        ctx.inFlight = true;
        ctx.failedLastTurn = false;
        // Count retries per submitted turn, not across the lifetime of a chat.
        // SDK retries emit agent_start themselves, so reset here instead.
        ctx.acc.state.modelRetry = null;
        ctx.acc.state.retried = false;
        ctx.acc.state.retryError = '';
        if (runAsGoal) {
          ctx.qualityPhase = continuing ? 'implementing' : 'executing';
          ctx.qualityReason = continuing ? '已继续执行，正在完成剩余工作' : '正在确认目标、输入与完成标准';
          if (!continuing) ctx.qualityRounds = 0;
          ctx._setHarness(continuing ? 'execute' : 'understand', 'running', ctx.qualityReason);
          if (!continuing) {
            ctx._checkpoint('plan.ready', {
              reason: '\u5df2\u5c06\u76ee\u6807\u3001\u5b8c\u6210\u6807\u51c6\u548c\u7c7b\u578b\u9a8c\u6536\u9879\u7f16\u6210\u6267\u884c\u8d26\u672c',
            });
          }
        }
        runControl.resetTurn(ctx.run, false, turn.internal === true && turn.runtimeRecovery === true);
        const toolFrom = runAsGoal && continuing
          ? goalToolStages.evidenceStart(ctx.harness, ctx.acc.state.tools, ctx.acc.state.tools.length)
          : ctx.acc.state.tools.length;
        const profile = goalQuality.deliveryProfile(ctx.goal);
        const goalDeliveryStart = ctx.acc.state.messages.length;
        let goalDeliveryFrom = goalDeliveryStart;
        const evidenceNow = async () => {
          const scanned = await require('./outputs').scanAsync(ctx.outputRoot, ctx.run.startedAt, ctx.run.startedAt);
          const outputSnapshot = require('./goal-delivery').fromReply(ctx.outputRoot, ctx.acc.state, scanned, {
            enabled: runAsGoal && !continuing && ctx.harness?.workKinds?.includes('document'),
            goal: ctx.goal, requestFrom: goalDeliveryStart, fromMessage: goalDeliveryFrom,
          });
          // Scanning yields to stop/pause and goal-disable actions. Let the
          // existing catch path preserve their receipts before changing audit state.
          if (interrupted() || ctx.closed || ctx.goalCancelled || ctx.run.stopReason || ctx.acc.status() !== 'idle')
            throw Object.assign(Error('成果采集已停止'), { code: 'EVIDENCE_INTERRUPTED' });
          return {
            outputSnapshot,
            evidence: goalQuality.collectEvidence(
              ctx.acc.state.tools.slice(toolFrom), outputSnapshot),
          };
        };
        let pluginGate = null, gateFinished = false;
        // Native pauses can arrive as exceptions after the provider wrote a
        // draft. Settle before cleanup so a resumed process sees the same hold.
        const finishPluginGeneration = async result => {
          if (!pluginGate || gateFinished) return result;
          gateFinished = true;
          const checked = await pluginGate.finish(result);
          if (!ctx.closed) require('./plugin-generation-gate.cjs').persistRejections(ctx.handle, ctx.piSession.sessionManager);
          return checked;
        };
        let restoreSkills = () => {};
        let restoreTools = () => {};
        let releaseImageTool = () => {};
        let releaseSetupTool = () => {};
        let releaseReminder;
        let releaseSearch;
        let modelRequestError = null;
        let checkingImageInput = false;
        try {
          const turnCancelled = () => interrupted() || ctx.closed || ctx.goalCancelled;
          const stopped = () => turnCancelled() || Boolean(ctx.run.stopReason);
          const prepared = await selection.activate(stopped, rawText);
          if (stopped()) return { ok: true, cancelled: true, manualStop: true };
          if (!prepared.ok || prepared.cancelled) return prepared;
          // Activation can still reject a fixed binding. Only accepted selections
          // may be inherited by later messages or goal recovery.
          if (turn.clearPluginSelection !== true && requestedPluginIds.length) ctx.persistPluginSelection(effectivePluginIds);
          if (runAsGoal) {
            ctx.goalPluginIds = effectivePluginIds.slice();
            ctx.goalPluginProjectId = String(turn.projectId || '').slice(0, 36);
          }
          restoreSkills = skillTurn.installPi(ctx.piSession, ctx.resources, selectedSkills, creating);
          ctx.turnReadScope = ctx.resourceReads.combine(ctx.resourceReads.create(prepared.readRoots), selectedSkills.readScope);
          if (runAsGoal && !continuing && profile.kind !== 'conversation') {
            ctx._beginGoalTurn();
            ctx.qualityPhase = 'executing';
            ctx.qualityReason = '\u6b63\u5728\u6309\u9a8c\u6536\u6807\u51c6\u8fde\u7eed\u5b8c\u6210\u5de5\u4f5c';
            ctx._setHarness('execute', 'running', ctx.qualityReason);
          }
          const first = !openingImagesRejected && !ctx.opts.resumePath && !ctx.acc.state.messages.some((item) => item.role === 'user')
            ? (ctx.opts.inputAttachments || []) : [];
          const files = (turnAttachments && turnAttachments.length) ? turnAttachments : first;
          const initialFromMessage = ctx.acc.state.messages.length;
          const inputPrepText = Object.prototype.hasOwnProperty.call(turn.inputPreparation || {}, 'userText')
            ? String(turn.inputPreparation.userText || '') : rawText;
          let materialUnderstanding = { eligible: false, status: 'bypass', prompt: '', rows: [] };
          if (files.length) {
            try {
              materialUnderstanding = await require('../conversation/conversation-input-preparation.cjs').prepare({
                text: inputPrepText, files, plugins: prepared.plugins,
                fallback: Boolean(turn.inputPreparation?.fallback), signal: turn.signal,
              });
            } catch (error) {
              materialUnderstanding = {
                eligible: true, status: 'error', rows: [],
                prompt: '本轮附件理解准备失败：' + String(error?.message || error) +
                  '\n请不要假设附件内容已经读取；如需继续，请先说明处理目标或重新提供材料。',
              };
            }
          }
          const promptText = !runAsGoal && ctx.goal.intent === 'goal'
            ? goalQuality.normalPrompt(rawText) : rawText;
          const visualFiles = files.filter(attachments.analysisImageMime);
          // Only local attachment checks are safe to replay. A vision service
          // or a later read tool may already have executed a request.
          checkingImageInput = visualFiles.length > 0;
          const visualInputs = await attachments.images(visualFiles);
          if (visualFiles.length !== visualInputs.length) {
            throw new Error('有图片无法读取或超过 20 MB，原图已保留，请检查文件后重试');
          }
          // Read the active model after the queued turn's model switch, not the
          // model captured when the conversation was originally opened.
          const observationInputs = imageRouting.observationInputs(ctx.prep.model, visualInputs, ctx.piSession.messages,
            { allowHistoryOmission: true });
          checkingImageInput = false;
          const chatTurn = !turn.controlled && !turn.internal && !turn.taskId && !ctx.handle.taskRef &&
            !ctx.handle.taskIds?.length && !runAsGoal && !ctx.goalVisible && turn.source !== 'automation';
          const ordinaryChat = !effectivePluginIds.length && chatTurn;
          if (ordinaryChat && ctx.opts.recallPersonal && !files.length && !selectedSkills.skills.length) {
            await require('../conversation/local-fork-recall.cjs').stage(ctx.piSession, inputPrepText,
              ctx.opts.recallPersonal, ctx.acc.state.messages);
            if (stopped()) return { ok: true, cancelled: true, manualStop: true };
          }
          releaseImageTool = require('./image-generation-tool.cjs').prepare(ctx, ordinaryChat,
            turn.submissionId || ctx.desktopControlScope);
          releaseSetupTool = require('./agent-setup-tool.cjs').prepare(ctx.piSession, ordinaryChat);
          ctx.questions?.prepare(chatTurn && turn.interactiveQuestions === true && !ctx.opts.ephemeral &&
            !ctx.opts.appContext && !ctx.handle.appPluginId && !turn.taskExecution && !turn.acceptanceReportPath &&
            ctx.prep.model?.capabilityProfile?.toolCalling?.state !== 'unsupported');
          restoreTools = require('./model-tools.cjs').prepare(ctx.piSession, ctx.prep.model,
            Boolean(effectivePluginIds.length || selectedSkills.skills.length ||
              runAsGoal && profile.kind !== 'conversation'));
          const nativeImages = Boolean(ctx.prep.model?.imageRouting === 'native' &&
            ctx.prep.model?.input?.includes('image'));
          const historyNotice = imageRouting.historyNotice(ctx.prep.model, visualInputs, ctx.piSession.messages);
          let modelPrompt = prepared.augment(attachmentContract.augment(promptText, files), historyNotice);
          if (observationInputs.length) {
            const observed = await vision.analyze(ctx.identity, observationInputs, promptText);
            if (!observed.ok) throw new Error(observed.reason || '视觉模型没有完成图片识别');
            modelPrompt = visionContract.augment(modelPrompt, observed);
          }
          if (interrupted()) return { ok: true, cancelled: true, manualStop: true };
          const contract = require('../conversation/agent-contract');
          const drawingTarget = ordinaryChat && drawingDelivery.target(inputPrepText);
          const drawingRequest = drawingTarget === 'image';
          const creationKind = ordinaryChat && !drawingRequest && !ctx.opts.readOnly && !selectedSkills.names.length &&
            !turn.modelRecovery && require('./edit-recovery.cjs').creationKind(inputPrepText);
          const tools = ctx.piSession.getActiveToolNames?.() || [];
          const skillGuide = !internal && !turn.controlled && !selectedSkills.names.length && !effectivePluginIds.length &&
            tools.includes('read')
            ? contract.skillReminder(ctx.resources?.resourceLoader?.getSkills?.()?.skills || []) : '';
          const sceneGuide = creationKind === 'scene' && tools.includes('write')
            ? '制作三维场景时，先按用户要求和技能指引完成必要检查，尽早用已授权工具建立最小可运行场景。验证后分步补充细节，达到原要求再交付。' : '';
          const guide = [skillGuide, sceneGuide].filter(Boolean).join('\n\n');
          modelPrompt = require('./input-context.cjs').augment(modelPrompt,
            [turn.promptText, contract.originalRequest(rawText, turn.inputPreparation),
              materialUnderstanding.eligible ? materialUnderstanding.prompt : ''].filter(Boolean).join('\n\n'));
          if (guide) releaseReminder = ctx.resources.remindForPrompt?.(modelPrompt, guide);
          await ctx.beginTurnJournal(turn);
          if (ctx.activeTurnJournal && effectivePluginIds.includes(creation.MCP_STUDIO_ID))
            ctx.activeTurnJournal.mcpStudio = true;
          // Preserve the plugin baseline and repair budget across native recovery
          // and an internal continuation of an authorized builder goal.
          const continuingBuilder = continuing && creation.packageAuthor(effectivePluginIds);
          if (!(internal && (turn.runtimeRecovery || continuingBuilder)) || !ctx.run.pluginGenerationTurn)
            ctx.run.pluginGenerationTurn = { permissionRevision: ctx.accessPolicy?.revision };
          const pluginGenerationTurn = ctx.run.pluginGenerationTurn;
          const startingPolicy = ctx.accessPolicy;
        const startingSession = ctx.piSession;
        const samePermissions = () => ctx.accessPolicy?.revision === startingPolicy?.revision;
        const approvedInPlace = () => startingPolicy?.mode === 'standard' && ctx.accessPolicy?.mode === 'full' &&
          ctx.piSession === startingSession && ctx.accessPolicy.workspaceRoot === startingPolicy.workspaceRoot &&
          ctx.accessPolicy.revision === startingPolicy.revision + 1;
          // An approved policy change can continue this user turn. A hidden
        // plugin repair may only use the policy captured before generation.
        const turnInterrupted = () => interrupted() || ctx.closed || ctx.goalCancelled ||
          ctx.liveAccess.changing() || Boolean(ctx.accessChanges.pending());
        const repairAllowed = () => !ctx.liveAccess.changing() && !ctx.accessChanges.pending() &&
          ctx.accessPolicy?.revision === pluginGenerationTurn.permissionRevision;
          pluginGate = await require('./plugin-generation-gate.cjs').begin({
            handle: ctx.handle, app: ctx.opts.app, identity: ctx.identity, logicalOwner: pluginGenerationTurn,
            selectedPluginIds: effectivePluginIds,
            cancelled: () => turnInterrupted() || Boolean(ctx.run.stopReason) || (!samePermissions() && !approvedInPlace()),
            // A confirmed in-place upgrade preserves this session and workspace.
            // Static draft inspection reads its outputs; a model repair uses the original policy.
            validationAllowed: () => samePermissions() || approvedInPlace(),
          repairAllowed,
            pauseConfirmed: () => Boolean(ctx.limitRequest || ctx.run.stallPending || ctx.run.protocolPending) &&
              !turnCancelled() && repairAllowed(),
            changed: () => ctx._emit({ kind: 'plugin-validation' }),
            repair: async prompt => {
              await ctx._promptComplete(prompt, { pluginRepair: true, canResume: repairAllowed });
              const snapshot = ctx._snapshot();
              const completion = snapshot.completion || {};
              const cancelled = turnCancelled();
              const paused = Boolean(ctx.limitRequest);
              return { ok: cancelled || paused && completion.reason !== 'error' ||
                  ctx.acc.status() === 'idle' && !ctx.run.stopReason,
                cancelled, paused, snapshot,
                ...(completion.reason === 'error' ? {
                  reason: completion.error, retrySafe: completion.retryable === true,
                } : {}) };
            },
          });
          if (!samePermissions() || !pluginGate.canStart()) return { ok: true, cancelled: true, manualStop: true };
          if (ordinaryChat && !files.length && !selectedSkills.names.length && !turn.modelRecovery &&
              !ctx.opts.appContext && !ctx.handle.appPluginId && !ctx.opts.ephemeral) {
            releaseSearch = require('./fresh-answer.cjs').prepare(ctx, inputPrepText);
          }
          let completion, verifyTarget;
          try {
            completion = await ctx._promptComplete(modelPrompt, { images: nativeImages ? visualInputs : [], drawingRequest,
                // A replacement session must not replay a checked question
                // as an ordinary model request after access was revoked.
                ...(releaseSearch ? { canResume: () => false } : {}),
                fileCreation: Boolean(creationKind),
                reasoningRecovery: turn.reasoningRecovery,
                workflowOutputFiles: ctx.opts.workflowOutputFiles });
            ctx.questions?.end();
            const finished = !completion?.incomplete && !stopped() && ctx.acc.status() === 'idle';
            if (finished && turn.source === 'automation' && repairAllowed() && ctx.accessPolicy?.mode !== 'readonly' &&
                !ctx.opts.readOnly && ctx.piSession.getActiveToolNames?.()?.includes('write')) {
              const webpage = require('./automation-web-delivery.cjs');
              const reply = webpage.pageReply(rawText, ctx.acc, initialFromMessage);
              if (reply === 'source' && !ctx.acc.state.tools.slice(toolFrom).some(tool => tool.isError || tool.state === 'error')) {
                completion = await ctx._promptComplete(webpage.correction,
                  { images: [], canResume: () => !stopped() && repairAllowed() });
              }
              // Reuse the current-turn HTML validation after the file journal is finalized.
              if (reply) verifyTarget = 'html';
            }
            if (finished && drawingTarget && drawingDelivery.needsFile(ctx.acc.state, initialFromMessage)) {
              verifyTarget = drawingTarget;
              if (drawingRequest && repairAllowed() && drawingDelivery.canCorrect(ctx, ctx.acc.state.tools.slice(toolFrom))) {
                completion = await ctx._promptComplete(drawingDelivery.RECOVERY,
                  { images: [], drawingRequest, drawingCorrection: true, canResume: repairAllowed });
                if (!drawingDelivery.needsFile(ctx.acc.state, initialFromMessage)) verifyTarget = '';
              }
            }
          } catch (error) {
            const described = modelErrors.describe(error);
            if (described.status === 404) modelRequestError = described;
            throw error;
          }
          if (interrupted()) return { ok: true, cancelled: true, manualStop: true };
          if (completion?.incomplete && !ctx.run.stopReason && !ctx.goalCancelled) {
            ctx.acc.markIncomplete(completion.incompleteReason || 'length');
            ctx.failedLastTurn = true;
            if (runAsGoal) {
              ctx.qualityPhase = 'blocked'; ctx.qualityReason = ctx.acc.snapshot().statusText;
              ctx.goalEnabled = false; ctx._endGoalTurn();
              ctx._checkpoint('run.blocked', { reason: ctx.qualityReason });
            }
            return { ok: false, failureKind: 'output-incomplete', retrySafe: false, modelRecoveryGoal: runAsGoal,
              reason: ctx.acc.snapshot().statusText, snapshot: ctx._snapshot() };
          }
          /*
           * Run the current goal once, resuming paused work before evidence review. After completion
           * or explicit blockage, later user messages return to ordinary conversation.
           */
          if (runAsGoal && profile.kind === 'conversation' && !ctx.run.stopReason && ctx.acc.status() === 'idle') {
            const reviewed = goalQuality.outcome(
              { messages: ctx.acc.state.messages }, initialFromMessage, { evidence: (await evidenceNow()).evidence, profile });
            ctx.qualityPhase = reviewed.phase;
            ctx.qualityReason = reviewed.reason;
            ctx.qualityRounds = Math.max(1, ctx.qualityRounds);
            ctx._checkpoint(reviewed.phase === 'reviewed' ? 'run.completed' : 'run.blocked', {
              reason: reviewed.reason,
            });
            ctx.goalEnabled = false;
            ctx.piSession.sessionManager.appendCustomEntry(goalQuality.ENTRY_TYPE, {
              phase: ctx.qualityPhase, reason: ctx.qualityReason, rounds: ctx.qualityRounds, at: Date.now(),
            });
            ctx._emit({ kind: 'quality-' + reviewed.phase });
          } else if (runAsGoal && !ctx.run.stopReason && ctx.acc.status() === 'idle') {
            let bundle = await evidenceNow();
            let evidence = bundle.evidence;
            let reviewed = null;
            let lastFingerprint = '';
            let stagnantCycles = 0;
            let cycleCount = 0;
            const maxCycles = 8;
            ctx._beginAudit();
            ctx._checkpoint('action.observed', {
              reason: '\u672c\u8f6e\u5b9e\u65bd\u5df2\u7ed3\u675f\uff0c\u5f00\u59cb\u6838\u5bf9\u771f\u5b9e\u7ed3\u679c',
              evidence: [
                'tools=' + evidence.toolCount,
                'files=' + evidence.meaningfulFileCount,
                'deliverables=' + evidence.deliverableCount,
              ],
            });
            while (!ctx.run.stopReason && ctx.acc.status() === 'idle' && cycleCount < maxCycles) {
              cycleCount += 1;
              ctx.qualityRounds += 1;
              ctx.qualityPhase = 'reviewing';
              ctx.qualityReason = cycleCount === 1
                ? '\u6b63\u5728\u8fdb\u884c\u786e\u5b9a\u6027\u9a8c\u6536\u548c\u72ec\u7acb\u590d\u6838'
                : '\u6b63\u5728\u590d\u6838\u7b2c ' + cycleCount + ' \u8f6e\u4fee\u8ba2\u7ed3\u679c';
              ctx._checkpoint('verification.started', { reason: ctx.qualityReason });
              ctx._emit({ kind: 'quality-review', cycle: cycleCount });
              reviewed = await independentReview({
                sdk: ctx.sdk, runtime: ctx.runtime, model: ctx.model, cwd: ctx.effectiveCwd, agentDir: ctx.prep.agentDir,
                goal: ctx.goal, spec: ctx.harness, evidence, profile, accessPolicy: ctx.accessPolicy,
                outputSnapshot: bundle.outputSnapshot, outputRoot: ctx.outputRoot,
              });
              const deterministicChecks = reviewed.deterministic &&
                Array.isArray(reviewed.deterministic.checks)
                ? reviewed.deterministic.checks : [];
              if (reviewed.phase === 'reviewed') {
                ctx._checkpoint('verification.passed', {
                  reason: reviewed.reason,
                  checks: deterministicChecks,
                  score: reviewed.score,
                });
                break;
              }
              const fingerprint = goalReview.fingerprint(reviewed);
              stagnantCycles = fingerprint && fingerprint === lastFingerprint
                ? stagnantCycles + 1 : 0;
              lastFingerprint = fingerprint;
              const canRetry = reviewed.retryable &&
                cycleCount < maxCycles && stagnantCycles < 2;
              const replan = stagnantCycles > 0;
              ctx._checkpoint('verification.failed', {
                reason: reviewed.reason,
                decision: replan ? 'replan' : 'retry',
                checks: deterministicChecks,
                score: reviewed.score,
                result: reviewed,
              });
              if (!canRetry) {
                if (reviewed.retryable) {
                  reviewed = {
                    ...reviewed,
                    retryable: false,
                    source: stagnantCycles >= 2
                      ? 'stagnation-guard' : 'cycle-guard',
                    reason: stagnantCycles >= 2
                      ? '\u540c\u4e00\u7c7b\u9a8c\u6536\u7f3a\u53e3\u8fde\u7eed\u51fa\u73b0\uff0cSoduWork \u5df2\u505c\u6b62\u65e0\u6548\u7a7a\u8f6c'
                      : '\u5df2\u8fbe\u5230\u672c\u6b21\u81ea\u52a8\u4fee\u8ba2\u8f6e\u6b21\u4e0a\u9650\uff0c\u4ecd\u672a\u8fbe\u5230\u4ea4\u4ed8\u6807\u51c6',
                  };
                }
                break;
              }
              if (replan) {
                ctx._checkpoint('replan.requested', {
                  reason: '\u539f\u4fee\u8865\u8def\u5f84\u6ca1\u6709\u6d88\u9664\u7f3a\u53e3\uff0c\u6b63\u5728\u6362\u65b9\u6848',
                });
              }
              ctx.qualityPhase = 'repairing';
              ctx.qualityReason = reviewed.reason;
              ctx._checkpoint('action.started', {
                focusKey: ctx.harness.focus && ctx.harness.focus.check,
                reason: replan
                  ? '\u6839\u636e\u91cd\u590d\u5931\u8d25\u4e8b\u5b9e\u91cd\u65b0\u89c4\u5212\u5e76\u6267\u884c'
                  : '\u6839\u636e\u9a8c\u6536\u7f3a\u53e3\u5b9a\u5411\u4fee\u8ba2',
              });
              ctx._emit({ kind: replan ? 'quality-replanning' : 'quality-repairing',
                cycle: cycleCount });
              goalDeliveryFrom = ctx.acc.state.messages.length;
              await ctx._promptComplete(goalLoop.cyclePrompt(
                ctx.harness, reviewed, { replan }));
              ctx.acc.rejectAudit();
              if (ctx.run.stopReason || ctx.acc.status() !== 'idle') break;
              bundle = await evidenceNow();
              evidence = bundle.evidence;
              ctx._checkpoint('action.observed', {
                reason: '\u4fee\u8ba2\u5df2\u7ed3\u675f\uff0c\u91cd\u65b0\u91c7\u96c6\u771f\u5b9e\u8bc1\u636e',
                evidence: [
                  'tools=' + evidence.toolCount,
                  'files=' + evidence.meaningfulFileCount,
                  'deliverables=' + evidence.deliverableCount,
                ],
              });
            }
            if (!reviewed && !ctx.run.stopReason) {
              reviewed = {
                phase: 'blocked',
                retryable: false,
                source: 'loop-runtime',
                reason: '\u76ee\u6807\u5faa\u73af\u6ca1\u6709\u5f62\u6210\u53ef\u9a8c\u6536\u7ed3\u8bba',
                gaps: [],
              };
            }
            if (!ctx.run.stopReason) {
              ctx._beginFinalAnswer();
              const finalized = await finalAnswer.compose({
                sdk: ctx.sdk,
                runtime: ctx.runtime,
                model: ctx.model,
                cwd: ctx.effectiveCwd,
                agentDir: ctx.prep.agentDir,
                goal: ctx.goal,
                reviewed,
                evidence,
                outputSnapshot: bundle.outputSnapshot,
                resourceFactory: (prompts) => sessionResources(
                  ctx.sdk, ctx.effectiveCwd, ctx.prep.agentDir, [], prompts, { accessPolicy: ctx.accessPolicy }),
              });
              const finalMessage = ctx.acc.appendAssistant(finalized.rendered, stream.SCOPES.GOAL_FINAL);
              ctx.piSession.sessionManager.appendCustomEntry(goalFinalizer.ENTRY_TYPE, {
                schemaVersion: goalFinalizer.SCHEMA_VERSION,
                structured: finalized.structured,
                rendered: finalized.rendered,
                source: finalized.source,
                attempts: finalized.attempts,
                rejected: finalized.rejected,
                at: finalMessage.completedAt,
              });
              ctx.acc.revealAudit();
              ctx._endGoalTurn();
              ctx.qualityPhase = reviewed.phase;
              ctx.qualityReason = reviewed.reason;
              ctx._checkpoint(reviewed.phase === 'reviewed'
                ? 'run.completed' : 'run.blocked', {
                reason: reviewed.reason,
                checks: reviewed.deterministic && reviewed.deterministic.checks,
              });
              ctx.goalEnabled = false;
              ctx.piSession.sessionManager.appendCustomEntry(goalQuality.ENTRY_TYPE, {
                phase: ctx.qualityPhase,
                reason: ctx.qualityReason,
                rounds: ctx.qualityRounds,
                at: Date.now(),
              });
              ctx._emit({ kind: 'quality-' + reviewed.phase });
            }
          } else if (runAsGoal && ctx.goalCancelled) {
            ctx.qualityPhase = 'cancelled';
            ctx.qualityReason = '';
            ctx.failedLastTurn = false;
            ctx._endGoalTurn();
          } else if (runAsGoal && ctx.limitRequest) {
            ctx.qualityPhase = 'paused';
            ctx.qualityReason = ctx.limitRequest.reason;
          } else if (runAsGoal) {
            ctx.qualityPhase = 'blocked';
            ctx.qualityReason = '本轮执行没有形成可复核的结果';
            ctx._setHarness('deliver', 'blocked', ctx.qualityReason);
            ctx.goalEnabled = false;
            ctx._endGoalTurn();
          }
          const recovering = ctx._scheduleProtocolRecovery({
            goalMode: runAsGoal, request: rawText,
            pluginIds: effectivePluginIds, projectId: turn.projectId, skills: selectedSkills.names,
          });
          deliveryResult = await finishPluginGeneration({ ok: true, paused: Boolean(ctx.limitRequest) && !recovering,
            recovering, modelRecoveryGoal: runAsGoal, snapshot: ctx._snapshot() });
          if (verifyTarget && !stopped() && require('./task-turn').resultState(deliveryResult) === 'completed') {
            // Finalize once so asynchronous media downloads and the ordinary
            // delivery archive share the same turn boundary and file receipts.
            let missing = verifyTarget;
            const verified = await ctx.finishTurnJournal(deliveryResult, async () => {
              const file = !stopped() && await drawingDelivery.verify(ctx, toolFrom, initialFromMessage,
                inputPrepText, stopped, verifyTarget).catch(() => null);
              if (file?.missing) missing = file.missing;
              if (!file || file.missing || stopped()) return false;
              if (file.link) ctx.handle.appendTaskMessage('assistant', file.link, [], '', 'drawing:' + ctx.desktopControlScope, ctx.prep.model.id);
              return true;
            });
            if (interrupted() || ctx.closed) return (deliveryResult = { ok: true, cancelled: true, manualStop: true });
            if (!stopped() && !verified) {
              ctx.acc.markIncomplete(missing === 'image' ? 'missing-image' : 'missing-html');
              deliveryResult = { ok: false, failureKind: 'output-incomplete', retrySafe: false,
                reason: ctx.acc.snapshot().statusText };
            }
          }
          deliveryResult = { ...deliveryResult, snapshot: ctx._snapshot() };
          if (deliveryResult.ok === false) ctx.failedLastTurn = true;
          return deliveryResult;
        } catch (e) {
          // On a rejected first send the composer owns the restored files.
          // Do not silently reattach them if the user removes them before retry.
          if (checkingImageInput) openingImagesRejected = true;
          if (interrupted() || ctx.closed || e?.code === 'EVIDENCE_INTERRUPTED' &&
              ctx.acc.status() === 'aborted' && !ctx.goalCancelled && !ctx.limitRequest)
            return { ok: true, cancelled: true, manualStop: true };
          if (ctx.goalCancelled) {
            ctx.failedLastTurn = false;
            ctx.qualityPhase = 'cancelled';
            ctx.qualityReason = '';
            ctx._endGoalTurn();
            return { ok: true, cancelled: true, snapshot: ctx._snapshot() };
          }
          if (runControl.isStallError(e)) {
            const stalled = ctx._scheduleStallRecovery({
              goalMode: runAsGoal, request: rawText,
              pluginIds: effectivePluginIds, projectId: turn.projectId, skills: selectedSkills.names,
            });
            if (stalled.recovering) {
              return await finishPluginGeneration({ ok: true, paused: false, recovering: true, snapshot: ctx._snapshot() });
            }
            ctx.failedLastTurn = true;
            return {
              ok: false, failureKind: 'agent-stall', retrySafe: true,
              terminalAt: Number(ctx.run.terminalAt || 0),
              paused: Boolean(ctx.limitRequest), reason: stalled.reason || String(e.message || e),
              snapshot: ctx._snapshot(),
            };
          }
          if (modelRequestError) {
            const reason = modelRequestError.publicText || '模型服务地址或模型不存在';
            ctx.failedLastTurn = true;
            if (runAsGoal) {
              ctx.qualityPhase = 'paused';
              ctx.qualityReason = reason;
              ctx.goalEnabled = false;
              ctx._setHarness('execute', 'paused', reason);
              ctx._checkpoint('run.paused', { reason, cause: 'model-unavailable' });
            }
            return { ok: false, failureKind: 'model-unavailable', phase: 'request',
              code: modelRequestError.code || 'MODEL_UNAVAILABLE', retrySafe: true,
              requiresModelChange: true, failedModelName: turn.modelName ?? ctx.modelSelection.capture(),
              reason, modelRecoveryGoal: runAsGoal, snapshot: ctx._snapshot() };
          }
          const protocolRecovering = ctx._scheduleProtocolRecovery({
            goalMode: runAsGoal, request: rawText,
            pluginIds: effectivePluginIds, projectId: turn.projectId, skills: selectedSkills.names,
          });
          if (protocolRecovering) {
            return await finishPluginGeneration({ ok: true, paused: false, recovering: true, snapshot: ctx._snapshot() });
          }
          if (ctx.limitRequest) {
            ctx.failedLastTurn = false;
            ctx.qualityPhase = 'paused';
            ctx.qualityReason = ctx.limitRequest.reason;
            const recovering = ctx._scheduleProtocolRecovery({
              goalMode: runAsGoal, request: rawText,
              pluginIds: effectivePluginIds, projectId: turn.projectId, skills: selectedSkills.names,
            });
            return await finishPluginGeneration({ ok: true, paused: !recovering, recovering, snapshot: ctx._snapshot() });
          }
          ctx.failedLastTurn = true;
          if (runAsGoal) {
            ctx.qualityPhase = 'blocked';
            ctx.qualityReason = '交付执行或复核没有跑完';
            ctx._checkpoint('run.blocked', {
              reason: ctx.qualityReason + '：' + String((e && e.message) || e),
            });
            ctx.goalEnabled = false;
            ctx._endGoalTurn();
          }
          return { ok: false, reason: '这一轮没跑成：' + String((e && e.message) || e),
              ...(checkingImageInput ? { failureKind: 'image-input', retrySafe: true } : {}),
              ...require('../../core/token-quota').fields(e),
            modelRecoveryGoal: runAsGoal, snapshot: ctx._snapshot() };
        } finally {
          // An incomplete response or provider error can follow a successful
          // file write. Retain the creator check without scheduling a repair
          // or replacing the original error with a discovery failure.
          try {
            if (pluginGate && !gateFinished && pluginGate.canStart())
              await finishPluginGeneration({ ok: false });
          } catch { /* Preserve the provider result. */ }
          finally { pluginGate?.dispose(); }
          if (ctx.opts.recallPersonal) require('../conversation/local-fork-recall.cjs').release(ctx.piSession);
          runControl.finishTurn(ctx.run);
          releaseSearch?.();
          releaseReminder?.();
          releaseImageTool();
          releaseSetupTool();
          ctx.questions?.end();
          try { restoreTools(); } finally { restoreSkills(); }
        }
      } finally {
        // Preflight can fail after issuing a grant, before a Pi turn exists.
        selection?.cleanup?.();
        if (started) {
          ctx.turnReadScope = undefined;
          await ctx.finishTurnJournal(deliveryResult);
          const capture = ctx._captureDirectDelivery(turn, deliveryResult);
          if (capture) await capture;
          ctx.inFlight = false;
          ctx._emit({ kind: ctx.limitRequest ? 'goal-paused' : 'turn-finished' });
          queueMicrotask(ctx._drainTurns);
        }
      }
    }
  };
}
module.exports = { create };
