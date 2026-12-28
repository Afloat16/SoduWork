/* Ordinary message rendering and incremental patching; NativeChat owns state. */
(function (global) {
  'use strict';
  // Auto growth caps at 400; explicit history windows retain the backend's 2000-message ceiling.
  function growMessageWindow(currentSize, addedCount) {
    const current = Number(currentSize) || 80, grown = current + addedCount;
    return Math.max(current, Math.min(grown, current <= 400 ? 400 : 2000));
  }
  function floorPlanStarter(snapshot, latestUser, outputs) {
    const history = snapshot.history || {};
    if (latestUser < 0 || history.messageEnd < history.totalMessages ||
        snapshot.historyRecovery?.incomplete || snapshot.historyRecovery?.reasonCode) return false;
    const messages = snapshot.messages;
    const last = messages[messages.length - 1];
    const savedLimit = last?.done === true && truncatedReasoning(last);
    if (snapshot.status === 'idle') {
      if (!snapshot.localReplica || !savedLimit) return false;
    } else if (!['reasoning-limit', 'missing-answer', 'execution_incomplete'].includes(snapshot.completion?.incompleteReason) &&
        !(snapshot.status === 'incomplete' && savedLimit)) return false;
    const user = messages[latestUser];
    if (!global.FloorPlanRequest?.forTurn(user.text || '', messages, latestUser)) return false;
    const absolute = history.messageIndices?.[latestUser] ?? (history.messageStart || 0) + latestUser;
    if (outputs.some(file => !file.deleted && (file.userMessageIndex === absolute ||
        user.submissionId && (file.turnId === user.submissionId || file.publishedTurnId === user.submissionId)))) return false;
    const journal = snapshot.fileChanges || snapshot.execution?.fileChanges;
    if (journal?.userMessageIndex === absolute && journal.files?.some(file => file.after?.exists)) return false;
    const blocks = messages.slice(latestUser + 1).flatMap(message => message.blocks || []);
    return blocks.some(block => block.kind === 'thinking' && block.text?.trim()) &&
      blocks.every(block => block.kind === 'thinking' || block.kind === 'text' && !block.text?.trim()) &&
      !(snapshot.tools || []).some(tool => tool.after >= latestUser &&
        !/^(?:ask_user|ask_user_question|AskUserQuestion|request_user_input)$/i.test(tool.name || ''));
  }
  function truncatedReasoning(row) {
    return row?.role === 'assistant' && ['length', 'max_tokens'].includes(row.stopReason) &&
        row.blocks?.some(block => block.kind === 'thinking') &&
        row.blocks.every(block => block.kind === 'thinking' || block.kind === 'text' && !block.text?.trim());
  }
  function followsReasoningLimit(snapshot, index) {
    const message = snapshot?.messages?.[index], previous = snapshot?.messages?.[index - 1];
    const indices = snapshot?.history?.messageIndices;
    return (!indices || indices[index] === indices[index - 1] + 1) &&
      !message?.historyTranscriptBoundary && truncatedReasoning(previous) &&
      previous.scope === message?.scope && previous.sourceAgent?.agentId === message?.sourceAgent?.agentId &&
      previous.sourceAgent?.runId === message?.sourceAgent?.runId;
  }
  function endedReasoningRecovery(snapshot, index) {
    const message = snapshot.messages[index];
    if (!message?.done || message.historyDisplayTruncated || !truncatedReasoning(message)) return false;
    const next = snapshot.messages[index + 1], history = snapshot.history;
    if (next) {
      if (next.role !== 'user') return false;
      const indices = history?.messageIndices;
      if (indices && indices[index + 1] !== indices[index] + 1) return false;
    } else if (snapshot.execution?.running || snapshot.status === 'streaming' ||
        history?.messageEnd < history?.totalMessages && !history?.nextIsUser) return false;
    if (snapshot.tools?.some(tool => tool.after === index)) return false;
    return message.blocks.some(block => block.reasoningPhase === 'recovery') || followsReasoningLimit(snapshot, index);
  }
  function create(ctx) {
  const uiText = value => global.SoduWorkI18n?.translateText?.(value) || value;
  const actionLabel = text => global.SoduWorkI18n?.html?.(text, text) || ctx.esc(uiText(text));
  const pluginBadges = global.ChatMessagePlugins?.create(ctx, () => { liveStreamShape = null; _render(); });
  const turnSummary = global.ChatTurnSummary?.create(ctx);
  const modelFailure = global.ChatModelFailure?.create(ctx, _render);
  const { _ctxText, _tokenText, _ctxHtml } = global.ChatContextMeter.create(ctx);
  const { _releaseScrollFollow, _ensureScrollFollow, _nearBottom, _followLatest, _updateScrollButton, _captureReadingAnchor, _restoreReadingAnchor, _preserveReadingPosition } = global.ChatScrollFollow.create(ctx);
  const markdown = global.ChatMarkdown.create(ctx, () => {
    if (ctx._snap?.status === 'streaming') _render();
  });
  const { rich, _richPlain, _streamText, _patchStreamNode, _ensureHlCss, _inject } = markdown;
  const _findDataNode = global.ChatDomPatch?.findDataNode || ((root, attribute, value) => {
    for (const node of root.querySelectorAll('[' + attribute + ']')) { if (node.getAttribute(attribute) === String(value)) return node; }
    return null;
  });
  let lastList = null, lastMessageCount = 0, lastHistoryStart = 0;
  let outputScope = '';
  let publicationIndex = null, publishedFiles = [];
  let liveStreamShape = null;
  let approvalMarkup = '';
  let streamMarkup = new WeakMap();
  let thinkingRef = null;
  const liveThinkingKeys = new Set();
  const foldedThinkingOwners = new Map();
  const acceptance = global.ChatAcceptanceResults.create(ctx, { rich, render: _render,
    invalidate: () => { liveStreamShape = null; _render(); } });
  function _pendingIsConfirmed(messages) {
    const text = String(ctx._pending || '');
    if (!text) return false;
    const sentAt = Number(ctx._pendingSentAt || 0);
    const baseline = ctx._pendingBaseline || {};
    const history = ctx._snap?.history || {};
    const baselineTotal = baseline.historyTotal == null ? NaN : Number(baseline.historyTotal);
    const baselineMessages = Number(baseline.messageCount);
    const submissionId = String(baseline.submissionId || '').trim();
    const normalized = value => String(value || '').trim();
    const isNewMessage = index => {
      const rawIndex = Array.isArray(history.messageIndices) ? Number(history.messageIndices[index]) : NaN;
      if (Number.isFinite(rawIndex) && Number.isFinite(baselineTotal) && baselineTotal >= 0) {
        return rawIndex >= baselineTotal;
      }
      return Number.isFinite(baselineMessages) && index >= baselineMessages;
    };
    return (messages || []).some((message, index) => {
      if (!message || message.role !== 'user') return false;
      if (submissionId && String(message.submissionId || '').trim() === submissionId) return true;
      if (message.text !== text && normalized(message.text) !== normalized(text)) return false;
      // A matching row from the send baseline is the authoritative echo even
      // when the adapter omits or rounds its timestamp. Older identical rows
      // still need a timestamp at or after the pending send time.
      if (isNewMessage(index)) return true;
      if (!(sentAt > 0)) return false;
      const messageAt = Number(message.sentAt || 0);
      return messageAt >= sentAt;
    });
  }
  // A device page contains public text. Only a verified archive view can
  // supply tools, attachment references and the local media index.
  const detailRetryDelays = [250, 1000, 3000];
  let detailRequest;
  function hasDeviceImage(list) {
    if (list.querySelector('.nmsg.ai .noutput-gallery [data-media-diagnostic="pending"]')) return true;
    // Markdown destinations and inline filenames do not produce a gallery
    // until the verified index is available. Never open the given path itself.
    const links = global.ChatOutputLinks;
    if (!links?.markdownPath || !links.isImage) return false;
    const selector = '.nmsg.ai[data-delivery-final="true"] .ntext :is(a,[data-output-image-ref],[data-staged-output],code)';
    for (const node of list.querySelectorAll(selector)) {
      if (node.closest('pre,.ntool,.nthink,blockquote')) continue;
      const inline = node.matches('code');
      if (inline && node.closest('a')) continue;
      // A quoted evidence filename can contain spaces. Skip shell examples.
      if (inline && /\s/.test(node.textContent) && !/^(?:\.\/)?\.soduwork\/evidence\/[^/\\]+$/.test(node.textContent)) continue;
      const raw = inline ? node.textContent : node.dataset.outputImageRef || node.dataset.stagedOutput ||
        node.dataset.outputHref || node.getAttribute('href');
      const name = links.markdownPath(raw);
      if (name && !/[?#\u0000-\u001f]/.test(name) && links.isImage({ name })) return true;
    }
    return false;
  }
  function clearDetailRequest() {
    detailRequest?.observer?.disconnect();
    if (detailRequest?.timer) global.clearTimeout(detailRequest.timer);
    detailRequest = null;
  }
  function requestDeviceDetails(list, scroll, historyIndexLoading) {
    const ref = ctx._ref, chatId = ctx._sessionId;
    // A legacy live marker without text cannot use the live reattach path.
    const missingBody = ctx._snap.historyRecovery?.bodyMissing === true;
    if (!ref || (ctx._snap.deviceLive && !missingBody) || detailRequest?.ref === ref) return;
    clearDetailRequest();
    const finish = () => global.ChatComposerBindings?.finishDeviceAccess?.(ctx, ref);
    if (!chatId || !ctx._ensure || ctx._snap.workOnly) return finish();
    if (!missingBody && (!ctx._snap.execution?.canContinueOnDevice ||
        !(ctx._snap.hasDeviceDetails || historyIndexLoading && hasDeviceImage(list)))) return finish();
    const request = detailRequest = { ref, retries: 0 };
    const owner = ctx._draftOwnerScope?.(), epoch = ctx._viewEpoch, scope = ctx._draftScopeEpoch;
    const samePage = () => detailRequest === request && ctx._ref === ref && ctx._sessionId === chatId && ctx._snap?.devicePage;
    const current = () => samePage() && ctx._viewEpoch === epoch &&
      ctx._draftScopeEpoch === scope && ctx._draftOwnerScope?.() === owner;
    function stop() {
      request.done = true;
      finish();
      if (samePage() && (missingBody || historyIndexLoading)) _render();
    }
    // Preserve older pages and in-progress edits. Resume after the user
    // returns to the latest turn and closes any active work card.
    function waitForReader() {
      const paused = scroll?.__soduworkScrollFollow?.follow === false;
      const editor = global.WorkEntrySheet?.active?.() &&
        document.querySelector('[data-plugin-surface="work-entry"],[data-plugin-surface="work-automation"]');
      if (!paused && !editor?.parentElement) return false;
      request.observer = new MutationObserver(() => {
        if (current() && (scroll?.__soduworkScrollFollow?.follow === false ||
            editor?.isConnected && global.WorkEntrySheet?.active?.())) return;
        request.observer.disconnect();
        if (samePage()) global.requestAnimationFrame(load);
      });
      if (scroll) request.observer.observe(scroll, { attributes: true, attributeFilter: ['data-scroll-follow'] });
      if (editor?.parentElement) request.observer.observe(editor.parentElement, { childList: true });
      return true;
    }
    async function load() {
      if (!samePage()) return;
      const root = document.documentElement;
      if (root.classList.contains('soduwork-auth-pending')) {
        // Startup may paint the saved text behind the login screen. Wait for
        // the gate to close and capture the signed-in owner on a fresh render.
        request.observer = new MutationObserver(() => {
          if (root.classList.contains('soduwork-auth-pending')) return;
          request.observer.disconnect();
          if (samePage()) {
            detailRequest = null;
            _render();
          }
        });
        request.observer.observe(root, { attributes: true, attributeFilter: ['class'] });
        return;
      }
      if (!current()) return stop();
      if (waitForReader()) return;
      let outcome;
      try {
        if (await ctx._ensure(chatId, ref, '', '', {
          previewOnly: true, onPreviewDeferred: (reason = 'deferred') => { outcome = reason; },
        })) {
          if (samePage()) finish();
          return;
        }
      } catch { outcome = 'retry'; }
      if (!samePage()) return;
      if (!current()) return stop();
      if (outcome === 'deferred' && waitForReader()) return;
      // Retry only transient reads. A refusal leaves the text intact and
      // must never turn a background read into a native session open.
      if (outcome && request.retries < detailRetryDelays.length) {
        request.timer = global.setTimeout(load, detailRetryDelays[request.retries++]);
        return;
      }
      stop();
    }
    global.requestAnimationFrame(load);
  }
  // A runtime question belongs to a live request, not to a message node.
  // Repainting or leaving the view must never answer it on the user's behalf.
  let runtimeQuestion;
  function releaseQuestion() {
    const previous = runtimeQuestion;
    runtimeQuestion = null;
    previous?.dialog?.close();
  }
  function validateReply(value) {
    if (typeof value !== 'string') return;
    if (value.length > 5000) return '每个回答最多 5000 个字符。';
    if (global.CreationCredentials?.sensitiveSubmission(value)) return '请勿在回答中输入密码、令牌或密钥。';
  }
  function syncQuestion(el) {
    const req = ctx._snap?.pendingUi;
    // A permission prompt can temporarily mask the active Pi request. The
    // dialog pauses while the dock is blocked and resumes only for the same ID.
    const blocked = ctx._snap?.pendingPermissions?.length;
    if (blocked && runtimeQuestion?.sameView() && !ctx._snap.localReplica) return;
    if (req?.method !== 'askUserQuestion' || !req.requestId || !ctx._ref ||
        blocked || ctx._snap.localReplica || !global.SoduWorkQuestions) {
      if (runtimeQuestion) releaseQuestion();
      return;
    }
    const ref = ctx._ref, epoch = ctx._viewEpoch, scope = ctx._draftScopeEpoch;
    const { requestId, method } = req;
    const sameView = () => ctx._ref === ref && ctx._viewEpoch === epoch && ctx._draftScopeEpoch === scope;
    const current = () => sameView() && ctx._snap?.pendingUi?.method === method && ctx._snap.pendingUi.requestId === requestId;
    const sameRequest = runtimeQuestion?.current();
    if (sameRequest && runtimeQuestion.dialog) return;
    const initialValues = sameRequest ? runtimeQuestion.retryValues : undefined;
    releaseQuestion();
    const request = runtimeQuestion = { sameView, current };
    async function reply(answer) {
      if (runtimeQuestion !== request || !current() || ctx._snap.pendingPermissions?.length || request.sent) return;
      request.sent = true;
      try {
        const result = await ctx._api().answerUi(ref, { method, requestId, ...answer });
        if (result?.ok !== false) return;
      } catch { /* Keep the pending request available for another attempt. */ }
      if (runtimeQuestion === request && sameView()) {
        // Retry only in this live request. Never retain an unchecked string
        // or copy answers to the transcript or persistent composer draft.
        request.retryValues = Object.fromEntries(Object.entries(answer.values || {}).filter(([, value]) =>
          typeof value !== 'string' || (global.CreationCredentials?.sensitiveSubmission && !validateReply(value))));
        request.dialog = null;
        global.petSay?.(uiText('提交回答失败，请重试'));
        ctx._scheduleRender();
      }
    }
    request.dialog = global.SoduWorkQuestions.askUserQuestion({
      anchor: el.querySelector('.nbox'), title: req.title, questions: req.questions, allowRequiredFalse: true,
      initialValues, validateReply,
      onAnswer: values => reply({ values }),
      onCancel(reason) {
        if (reason === 'cancel') return reply({ cancelled: true });
        if (runtimeQuestion === request) runtimeQuestion = null;
      },
    });
    if (!request.dialog) releaseQuestion();
  }
  function reset() {
    releaseQuestion();
    clearDetailRequest();
    global.SoduWorkReadAloud?.stop();
    global.ChatToolDetails?.reset(ctx);
    global.ChatCrew?.close?.();
    pluginBadges?.reset();
    global.ChatThinkingCollapse?.reset(lastList);
    _releaseScrollFollow();
    markdown.reset();
    global.ChatOutputLinks?.resetDecorateCache?.();
    lastList = null; lastMessageCount = 0; liveStreamShape = null; thinkingRef = null; outputScope = ''; publicationIndex = null; publishedFiles = [];
    streamMarkup = new WeakMap();
    liveThinkingKeys.clear();
    foldedThinkingOwners.clear();
    acceptance.reset();
    approvalMarkup = '';
    turnSummary?.reset();
    modelFailure?.reset();
  }

  const CARET = '<svg class="nthink-caret" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
  const THINK_ICON = '<svg class="nthink-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6a3 3 0 0 0-5.8-1A3.5 3.5 0 0 0 4 11a3.5 3.5 0 0 0 1.8 6.4A3.2 3.2 0 0 0 12 19V6Zm0 0a3 3 0 0 1 5.8-1A3.5 3.5 0 0 1 20 11a3.5 3.5 0 0 1-1.8 6.4A3.2 3.2 0 0 1 12 19"/><path d="M7 9c2 0 3 1 3 3m-4 3c0-1.5.7-2.4 2-2.8M17 9c-2 0-3 1-3 3m4 3c0-1.5-.7-2.4-2-2.8"/></svg>';
  const COPY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><g class="ncopy-default"><rect x="8.5" y="7.5" width="10.5" height="12" rx="2"/><path d="M15.5 7.5V6A2.5 2.5 0 0 0 13 3.5H6A2.5 2.5 0 0 0 3.5 6v8A2.5 2.5 0 0 0 6 16.5h2.5"/></g><path class="ncopy-check" d="m5.5 12.5 3.2 3.2 9.8-10"/></svg>';
  const BRANCH_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3v12"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>';
  function _copyButton(text, className, afterBlock = -1) {
    return '<button type="button" class="' + (className || 'ntext-copy') +
      '" data-copy-message="' + ctx.esc(String(text || '')) +
      '"' + (afterBlock >= 0 ? ' data-copy-after-block="' + afterBlock + '"' : '') +
      ' title="复制内容" aria-label="复制内容">' + COPY_ICON + '</button>';
  }
  function _branchButton() {
    return '<button type="button" class="nmessage-branch" data-branch-conversation' +
      ' title="在新对话中创建分支" aria-label="在新对话中创建分支">' + BRANCH_ICON + '</button>';
  }

  // Use persisted event times only; opening an older transcript must not create a new time.
  function _messageFooter(message, text, afterBlock = -1, messageIndex = '') {
    const user = message.role === 'user';
    const value = user ? message.sentAt : (message.done !== false ? message.completedAt : null);
    const epoch = typeof value === 'number' ? value : (value ? Date.parse(value) : NaN);
    const date = new Date(epoch);
    let time = '';
    if (Number.isFinite(epoch) && epoch > 0 && Number.isFinite(date.getTime())) {
      const pad = number => String(number).padStart(2, '0');
      const clock = pad(date.getHours()) + ':' + pad(date.getMinutes());
      const full = date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
        ' ' + clock + ':' + pad(date.getSeconds());
      const now = new Date();
      const today = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
      const locale = global.SoduWorkI18n?.getLocale?.() || 'zh-CN';
      const day = today ? '' : new Intl.DateTimeFormat(locale, {
        ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}), month: 'short', day: 'numeric',
      }).format(date) + ' ';
      time = '<span class="nmessage-time" title="' + (user ? '发送时间' : '输出完成时间') + '">' +
        '<time data-user-content tabindex="0" datetime="' + date.toISOString() + '" title="' + full + '">' +
        ctx.esc(day + clock) + '</time></span>';
    }
    const copy = String(text || '').trim() ? _copyButton(text, user ? 'nmessage-copy' : 'ntext-copy', afterBlock) : '';
    const speech = !user && message.done !== false && String(text || '').trim()
      ? global.SoduWorkReadAloud?.button(text, ctx._ref, messageIndex, ctx.esc) || '' : '';
    const delivery = user && message.deliveryUnconfirmed ? '<span data-delivery-unconfirmed>' + ctx.esc(uiText('发送未确认')) + '</span>' : '';
    let branch = '';
    if (!user && message.done !== false) {
      branch = ctx._snap?.execution?.canBranch ? _branchButton() :
        global.LocalChatFork?.replyButton(ctx, message, messageIndex) || '';
    }
    return time || copy || speech || delivery || branch ? '<div class="nmessage-footer">' + delivery + time + speech + copy + branch + '</div>' : '';
  }

  // A provider message can end before a tool runs. Only the last substantive
  // reply in a completed user turn owns the answer actions, including archives.
  function _finalReplyIndexes(messages, tools, settled) {
    const results = new Set();
    const orderedTools = tools.map(tool => ({ tool, after: Math.max(0, Number(tool.after) || 0) })).sort((a, b) => a.after - b.after);
    let candidate = -1, toolIndex = 0;
    const finish = (boundary, complete) => {
      const message = messages[candidate];
      // Pi may merge a permission/length continuation with earlier tool calls.
      // Only explicit block order can place a same-message tool before the answer.
      const blocks = message?.blocks || [];
      const lastText = blocks.findLastIndex(block => block.kind === 'text' && String(block.text || '').trim());
      let followedByTool = false;
      while (toolIndex < orderedTools.length && orderedTools[toolIndex].after < boundary) {
        const { tool, after } = orderedTools[toolIndex++];
        const call = after === candidate ? blocks.findIndex(block => block.kind === 'toolcall' && block.toolCall?.id === tool.id) : -1;
        if (after > candidate || after === candidate && !(call >= 0 && call < lastText && ['done', 'error'].includes(tool.state))) followedByTool = true;
      }
      if (complete && candidate >= 0 && !followedByTool) results.add(candidate);
      candidate = -1;
    };
    messages.forEach((message, index) => {
      if (message.role === 'user') { finish(index, true); return; }
      if (message.role !== 'assistant' || message.nativeStatusOnly) return;
      const blocks = (message.blocks || []).filter(block => block.kind === 'toolcall' || String(block.text || '').trim());
      const incomplete = message.done === false || message.errorMessage ||
        /^(tool_?use|tool_?calls?|error|aborted|cancelled|canceled|length|max_tokens)$/i.test(message.stopReason || '');
      if (!blocks.length) { if (incomplete) candidate = -1; return; } // Ignore successful usage-only tails.
      const last = blocks[blocks.length - 1];
      candidate = !incomplete && last.kind === 'text' && last.done !== false ? index : -1;
    });
    finish(Infinity, settled);
    return results;
  }

  function _computerTool(tool) {
    const args = tool && tool.args;
    const signal = [tool && tool.name, tool && tool.tool, tool && tool.command,
      typeof args === 'string' ? args : '', args && args.command, args && args.cmd, args && args.script]
      .filter(Boolean).join(' ');
    return /computer-use|compute-use|screen\.ps1|操作电脑|桌面操作/i.test(signal);
  }

  function _syncComputerGlow(active) {
    const doc = global.document;
    if (!doc || !doc.body) return;
    let glow = doc.getElementById('computerActivityGlow');
    if (active && !glow) {
      glow = doc.createElement('div');
      glow.id = 'computerActivityGlow';
      glow.className = 'computer-activity-glow';
      glow.setAttribute('aria-hidden', 'true');
      doc.body.appendChild(glow);
    }
    if (glow) glow.classList.toggle('is-active', Boolean(active));
    if (!active && glow) glow.remove();
  }

  /* Streaming snapshots arrive once per provider token. Rebuilding the full
     transcript for each one is expensive: Markdown, tool grouping, output
     hydration, and the DOM diff all repeat work that changed only in the last
     text block. Keep a small structural fingerprint and patch the live tail
     in place while the turn is streaming. A structural change falls back to
     the normal renderer so all rich behavior remains authoritative. */

  function _messageOwner(index, snap = ctx._snap) {
    const absolute = snap?.history?.messageIndices?.[index];
    return String(Number.isInteger(absolute) ? absolute : (Number(snap?.history?.messageStart) || 0) + index);
  }
  function _streamStructure(snap, messages, tools) {
    const textBlocks = [], thinkingBlocks = [], messageShape = [];
    const start = Math.max(0, messages.length - 24);
    messages.slice(start).forEach((message, offset) => {
      const index = start + offset;
      const blocks = Array.isArray(message && message.blocks) ? message.blocks : [];
      const shape = [index, _messageOwner(index, snap), message && message.role || '', message?.taskOutputKey || '', global.AgentBrand?.sourceKey(message?.sourceAgent) || '', blocks.length, Boolean(message?.done), message?.sentAt || '', message?.completedAt || ''];
      let textIndex = 0;
      blocks.forEach((block, blockIndex) => {
        const kind = block && block.kind || '';
        shape.push(kind + ':' + Boolean(block?.done) + ':' + (block?.reasoningPhase || '') + ':' + (kind === 'text' && Boolean(String(block.text || '').trim())));
        if (kind === 'text') textBlocks.push({ index, blockIndex, textIndex: textIndex++, text: String(block.text || '') });
        if (kind === 'thinking') thinkingBlocks.push({ index, blockIndex, blockKey: block.index ?? blockIndex, text: String(block.text || '') });
      });
      messageShape.push(shape.join(':'));
    });
    const toolShape = tools.slice(-40).map((tool) => [
      String(tool && tool.id || ''), String(tool && tool.state || ''), global.AgentBrand?.sourceKey(tool?.sourceAgent) || '',
      String(tool && tool.name || ''), tool.phase || '', tool.phase === 'preparing' ? tool.args?.path || '' : '', Number(tool && tool.after || 0), global.ChatTools?.kind?.(tool) || '', ctx._openTool.has(tool.id) && tool.state !== 'running' ? tool.detailVersion || '' : '',
    ].join(':'));
    // Older active tools still affect retained rows and the turn's crew status.
    // Track their identity without inspecting large tool arguments or receipts.
    const runningToolShape = tools.filter(tool => tool?.state === 'running').map(tool => JSON.stringify([
      String(tool.id || ''), Number(tool.after || 0), global.AgentBrand?.sourceKey(tool.sourceAgent) || '',
    ]));
    const execution = snap.execution || {};
    const queue = execution.turnQueue || {};
    const queueShape = [queue.activeQueueId || '', execution.controlled?.status || '',
      ...(queue.tasks || []).map(task => [task.queueId, task.taskId, task.status].join(':'))];
    return {
      ref: ctx._ref,
      status: snap.status || '',
      liveTextKey: ctx._liveTextKey,
      messages: messages.length,
      windowSize: Math.max(80, Number(ctx._messageWindowSize) || 80),
      tools: tools.length,
      textBlocks, thinkingBlocks, messageShape, toolShape, runningToolShape, queueShape,
      running: Boolean(execution.running),
      paused: Boolean(execution.limitRequest),
      stopped: Boolean(execution.stopped),
      quality: String((execution.quality || {}).phase || ''),
      pendingUi: Boolean(snap.pendingUi),
      notice: String((Array.isArray(snap.notices) && snap.notices[snap.notices.length - 1] || {}).message || ''),
    };
  }

  function _sameArray(a, b) {
    return a.length === b.length && a.every((value, index) => value === b[index]);
  }

  function assistantMarkup(html, streaming) {
    return global.ChatOutputLinks?.presentDeliveryPaths?.(html, streaming) ?? html;
  }

  function _patchLiveStream(list, snap, messages, tools) {
    if (!list || !snap || snap.status !== 'streaming' || !liveStreamShape) return false;
    const shape = _streamStructure(snap, messages, tools);
    if (shape.ref !== liveStreamShape.ref || shape.status !== liveStreamShape.status ||
        shape.liveTextKey !== liveStreamShape.liveTextKey ||
        shape.messages !== liveStreamShape.messages || shape.windowSize !== liveStreamShape.windowSize ||
        shape.tools !== liveStreamShape.tools ||
        !_sameArray(shape.messageShape, liveStreamShape.messageShape) ||
        !_sameArray(shape.toolShape, liveStreamShape.toolShape) ||
        !_sameArray(shape.runningToolShape, liveStreamShape.runningToolShape) ||
        !_sameArray(shape.queueShape, liveStreamShape.queueShape) ||
        shape.running !== liveStreamShape.running || shape.paused !== liveStreamShape.paused ||
        shape.stopped !== liveStreamShape.stopped || shape.quality !== liveStreamShape.quality ||
        shape.pendingUi !== liveStreamShape.pendingUi || shape.notice !== liveStreamShape.notice) return false;

    let valid = true;
    // Use the same live-block identity as the full renderer. Waiting, thinking,
    // and tool-only turns must never rewrite a previous result as streaming text.
    const liveTextBlocks = shape.textBlocks.filter(block =>
      block.index + ':' + block.blockIndex === ctx._liveTextKey);
    liveTextBlocks.forEach((block) => {
      const node = _findDataNode(list, 'data-chat-node', 'message:' + block.index);
      const text = node && node.querySelectorAll('.ntext')[block.textIndex];
      if (!text) { valid = false; return; }
      const html = assistantMarkup(_streamText(block.text), true);
      if (streamMarkup.get(text) !== html) {
        const next = text.cloneNode(false);
        next.innerHTML = html;
        const lines = html.includes('<p data-media-candidate=');
        if ((ctx._outs?.length || lines) && global.ChatOutputLinks) {
          const owner = node.cloneNode(false);
          owner.appendChild(next);
          if (lines) ChatOutputLinks.recoverMediaLines(owner, ctx._outs || [], ctx._ref, snap, text);
          if (ctx._outs?.length) ChatOutputLinks.linkify(owner, ctx._outs, ctx._outAt || '', false, snap);
        }
        _patchStreamNode(text, next);
        // Only changed markup can introduce new media. Leave earlier replies
        // and their playback handlers untouched during token/usage updates.
        global.ChatMedia?.hydrate(text);
        if (lines && ctx._outs?.length && global.ChatOutputLinks) {
          const options = { ref: ctx._ref, api: ctx._api() };
          ChatOutputLinks.hydrateImages(text, ctx._outs, options);
          ChatOutputLinks.hydrateVideos(text, ctx._outs, options);
        }
        streamMarkup.set(text, html);
      }
      const copy = node.querySelector('.nmessage-footer [data-copy-message]');
      if (copy) {
        const copyText = (messages[block.index]?.blocks || []).filter(item => item.kind === 'text').map(item => item.text || '').join('\n\n');
        if (copy.getAttribute('data-copy-message') !== copyText) copy.setAttribute('data-copy-message', copyText);
      }
    });
    shape.thinkingBlocks.forEach((block) => {
      const before = liveStreamShape.thinkingBlocks.find(previous => previous.index === block.index && previous.blockKey === block.blockKey);
      if (before && before.text === block.text) return;
      const node = _findDataNode(list, 'data-chat-node', 'message:' + block.index);
      const body = node && node.querySelector('[data-thinking-body="' + block.index + ':' + block.blockKey + '"]');
      if (!body) { valid = false; return; }
      /* Skipped rows have no user-visible scroll state; reading their scroll
         metrics would force a layout of the skipped row on every token. */
      const hidden = typeof body.checkVisibility === 'function' &&
        !body.checkVisibility({ contentVisibilityAuto: true });
      const follow = !hidden && body.scrollHeight - body.scrollTop - body.clientHeight < 36;
      if (body.firstChild?.nodeType === 3 && body.childNodes.length === 1) body.firstChild.nodeValue = block.text;
      else body.textContent = block.text;
      if (follow && body.closest('.nthink.is-live')) body.scrollTop = body.scrollHeight;
    });
    // Setup progress stays visible even while the diagnostic body is collapsed.
    tools.filter((tool) => tool && tool.state === 'running').forEach((tool) => {
      if (tool.name === 'soduwork_agent_setup') {
        const row = _findDataNode(list, 'data-tool-node', tool.id);
        const summary = row?.querySelector('.ntool-args');
        const title = row?.querySelector('.ntool-name');
        const view = global.ChatTools?.render(tool);
        if (view?.setup && summary && summary.textContent !== view.sub) summary.textContent = view.sub;
        if (view?.setup && title && title.textContent !== view.title) title.textContent = view.title;
      }
      if (!ctx._openTool.has(tool.id) || tool.phase === 'preparing' || global.ChatTools?.render(tool)?.side || global.ChatTools?.isCommandTool?.(tool)) return;
      const node = _findDataNode(list, 'data-tool-node', tool.id);
      const body = node && node.querySelector('.ntool-body');
      if (!body) { valid = false; return; }
      const html = _toolHtml(tool);
      if (streamMarkup.get(body) === html) return;
      const holder = document.createElement('template');
      holder.innerHTML = html;
      const next = holder.content.querySelector('.ntool-body');
      if (next) {
        _patchStreamNode(body, next);
        global.ChatMedia?.hydrate(body);
      }
      streamMarkup.set(body, html);
    });
    if (!valid) return false;
    liveStreamShape = shape;
    ctx._refreshTurnMetrics?.();
    return true;
  }

  function historyOmission(message) {
    if (message.historyDisplayTruncated && ctx._snap?.devicePage && Number.isSafeInteger(message.position)) {
      return '<button type="button" class="sw-btn nchat-history-gap" data-device-expand="' + message.position +
        '">' + ctx.esc(uiText('展开完整消息')) + '</button>';
    }
    return message.historyDisplayTruncated ? '<div class="nruntime-notice is-info">' +
      ctx.esc(uiText('单条历史消息过大，请在原执行底座查看完整内容')) + '</div>' : '';
  }

  function userMessageHtml(message, goal = {}, deliveryUnconfirmed = false) {
    const { text, attachments, plugins, sentAt } = message;
    const footer = _messageFooter({ role: 'user', sentAt, deliveryUnconfirmed }, text);
    const files = global.ConversationAttachments ? ConversationAttachments.messageHtml(attachments) : '';
    const badges = pluginBadges?.html(plugins) || (plugins || []).map(item => '<span class="nmessage-plugin"><span class="nmessage-plugin-label">' + ctx.esc(item.name || item.key || 'Plugin') + '</span></span>').join('');
    const tail = (badges ? '<div class="nmessage-plugins">' + badges + '</div>' : '') + files + historyOmission(message) + footer;
    return global.WorkIntent && typeof WorkIntent.userMessage === 'function'
      ? WorkIntent.userMessage(text, goal, tail)
      : '<div class="nmsg user"><div class="nbubble"><span data-user-content>' + ctx.esc(text) + '</span>' +
        '</div>' + tail + '</div>';
  }

  function installOnly(plugins, history) {
    return (plugins === undefined ? history?.leadingInstallOnly : global.ChatNamedDeliverables?.packageAuthoring(plugins))
      ? ' data-install-only="true"' : '';
  }
  // Older pages use the same reply presentation as the live transcript.
  function _historyMessageHtml(snapshot, index, final, lastTool, turnPlugins, folded = false) {
    const message = snapshot.messages[index], owner = _messageOwner(index, snapshot);
    if (message.role === 'user') return userMessageHtml(message, owner === '0' ? ctx._sessionOptions : {});
    const blocks = message.blocks || [];
    const text = blocks.slice(lastTool + 1).filter(block => block.kind === 'text').map(block => block.text).join('\n\n');
    return '<div class="nmsg ai"' + installOnly(turnPlugins, snapshot.history) + ' data-chat-node="message:' + index + '" data-message-owner="' + owner +
      '" data-delivery-current="false" data-delivery-final="' + final + '" data-output-task="' + ctx.esc(message.taskId || '') + '">' +
      (folded ? '' : blocks.map((block, at) => _blockHtml(index, block, at, snapshot, true)).join('')) + historyOmission(message) +
      (final ? _messageFooter(message, text, lastTool, owner) : '') + '</div>';
  }
  function _historyReviewCards(snap) {
    return acceptance.timeline(ctx._collabEntries(), snap.messages, 0, snap, true);
  }

  function thinkingState(mi, b, blockIndex, snapshot, historicalPage) {
    if (thinkingRef !== ctx._ref) {
      thinkingRef = ctx._ref;
      liveThinkingKeys.clear();
      foldedThinkingOwners.clear();
    }
    const k = (historicalPage ? 'history-' + _messageOwner(mi, snapshot) : mi) + ':' + (b.index ?? blockIndex);
    const messages = snapshot?.messages || [];
    const message = messages[mi];
    const lastAtLimit = truncatedReasoning(message) && blockIndex === message.blocks.findLastIndex(block => block.kind === 'thinking');
    const limit = b.reasoningPhase === 'limit' || lastAtLimit;
    const recovery = b.reasoningPhase === 'recovery' || !b.reasoningPhase && blockIndex === 0 && followsReasoningLimit(snapshot, mi);
    const label = lastAtLimit && endedReasoningRecovery(snapshot, mi) ? '续接结束，仍未生成答复' :
      recovery ? '续接答复' : limit ? '思考已达到输出上限' : '深度思考';
    const active = !historicalPage && snapshot?.status === 'streaming' && mi === messages.length - 1 &&
      !message?.done && !b.done && blockIndex === (message?.blocks || []).length - 1;
    if (active) liveThinkingKeys.add(k);
    else if (liveThinkingKeys.delete(k)) { ctx._openThink.delete(k); ctx._closedThink?.delete(k); }
    const open = ctx._openThink.has(k) || (active && !ctx._closedThink?.has(k));
    return { k, label, active, open };
  }

  function _blockHtml(mi, b, blockIndex, snapshot = ctx._snap, historicalPage = false, insideCard = false) {
    if (b.kind === 'status') return '<div class="nruntime-notice"><span aria-hidden="true"></span><p data-user-content>' +
      ctx.esc(b.text) + '</p></div>';
    if (b.kind === 'thinking') {
      const { k, label, active, open } = thinkingState(mi, b, blockIndex, snapshot, historicalPage);
      return '<div class="nthink' + (open ? ' open' : '') + (active ? ' is-live' : '') + '"' +
        (insideCard ? ' data-tool-node="reasoning:' + ctx.esc(k) + '"' : '') + '>' +
        '<button type="button" class="nthink-head" data-think="' + k + '" aria-expanded="' + open + '">' + THINK_ICON +
          '<span>' + ctx.esc(uiText(label)) + '</span>' + CARET + '</button>' +
        '<div class="nthink-body" data-thinking-body="' + k + '" data-user-content>' + ctx.esc(b.text) + '</div></div>';
    }
    if (b.kind === 'text') {
      if (acceptance.supersededText(mi, blockIndex, snapshot)) return '';
      // Stream Markdown at a bounded rate without discarding earlier content;
      // settled blocks use the ordinary sanitized Markdown cache.
      const streaming = !historicalPage && snapshot?.status === 'streaming' &&
        ctx._liveTextKey === mi + ':' + blockIndex;
      const content = streaming ? _streamText(b.text) :
        (acceptance.html(b.text, _messageOwner(mi, snapshot) + ':' + blockIndex, mi, snapshot, historicalPage) || rich(b.text));
      return '<div class="ntext" data-block="' + blockIndex + '">' + assistantMarkup(content, streaming) + '</div>';
    }
    return '';        // Tool cards already represent toolcall blocks; do not render them twice.
  }

  // Use message positions for display only; the stored conversation and tool receipts stay intact.
  function _commandTimeline(snapshot, input, {
    start = 0, end = snapshot.messages?.length || 0, historicalPage = false, boundaries = new Set(),
  } = {}) {
    const messages = snapshot.messages || [];
    const folded = new Set();
    const chatTools = global.ChatTools;
    if (!chatTools?.isCommandTool || !chatTools?.render) {
      return { tools: chatTools?.groupConsecutiveCommands?.(input, messages) || input, folded };
    }
    const at = new Map(), replacement = new Map();
    const beforeWindow = [], ordered = [], afterWindow = [];
    for (const tool of input) {
      const index = Math.max(0, Number(tool?.after) || 0);
      if (index < start) beforeWindow.push(tool);
      else if (index >= end || !Number.isInteger(index)) afterWindow.push(tool);
      else {
        if (!at.has(index)) at.set(index, []);
        at.get(index).push(tool);
      }
    }
    const indices = snapshot.history?.messageIndices;
    let group = [], pending = [], actor;
    const source = value => global.AgentBrand?.sourceKey?.(value) ||
      JSON.stringify([value?.agentId || '', value?.runId || '', value?.nodeKey || '']);
    const renderThoughts = thoughts => thoughts.map(({ index, blocks, owner }) => {
      folded.add(index);
      return blocks.map(({ block, blockIndex, k }) => {
        foldedThinkingOwners.set(k, owner);
        return _blockHtml(index, block, blockIndex, snapshot, historicalPage, true);
      }).join('');
    }).join('');
    const flush = () => {
      if (group.length) {
        const anchor = group[0].index;
        const key = String(group[0].tool.id || anchor);
        const hasReasoning = pending.length || group.some(row => row.before.length);
        group.forEach(({ tool, before }, offset) => {
          const after = offset === group.length - 1 ? pending : [];
          if (!hasReasoning && anchor === tool.after) return;
          replacement.set(tool, Object.defineProperties({}, {
            ...Object.getOwnPropertyDescriptors(tool),
            after: { value: anchor, enumerable: true, writable: true, configurable: true },
            ...(hasReasoning ? { commandActivity: { value: {
              key, before: renderThoughts(before), after: renderThoughts(after),
            }, enumerable: true } } : {}),
          }));
        });
      }
      group = [];
      pending = [];
      actor = undefined;
    };
    const adopt = next => {
      if (actor !== undefined && actor !== next) flush();
      actor = next;
    };
    for (let index = start; index < end; index++) {
      const message = messages[index];
      const commands = (at.get(index) || []).map(tool => ({
        tool, ordinary: chatTools.isCommandTool(tool) && chatTools.render(tool).commandOnly,
      }));
      if (boundaries.has(index) || (indices && index > start && indices[index] !== indices[index - 1] + 1)) flush();
      const isolated = message.role !== 'assistant' || message.historyTranscriptBoundary ||
        message.historyDisplayTruncated || message.taskOutputKey || message.attachments?.length ||
        String(message.text || '').trim() || commands.some(command => !command.ordinary);
      const blocks = message.blocks || [];
      if (isolated || blocks.some(block => block.kind !== 'thinking' &&
        String(block.kind).toLowerCase() !== 'toolcall' && (block.kind !== 'text' || block.text?.trim()))) {
        flush();
      } else {
        const owner = _messageOwner(index, snapshot);
        const thoughts = blocks.flatMap((block, blockIndex) => {
          if (block.kind !== 'thinking') return [];
          return [{ block, blockIndex, ...thinkingState(index, block, blockIndex, snapshot, historicalPage) }];
        });
        if (thoughts.some(({ active, label, open, block, k }) => active || label !== '深度思考' ||
          block.reasoningPhase || (open && foldedThinkingOwners.get(k) !== owner))) flush();
        else if (thoughts.length) {
          // Older archives can identify the command without branding its parent message.
          if (message.sourceAgent) adopt(source(message.sourceAgent));
          pending.push({ index, blocks: thoughts, owner });
        }
      }
      for (const { tool, ordinary } of commands) {
        ordered.push(tool);
        if (!ordinary) {
          flush();
          continue;
        }
        adopt(source(tool.sourceAgent || message.sourceAgent));
        group.push({ tool, index, before: pending });
        pending = [];
      }
    }
    flush();
    return { tools: [...beforeWindow, ...ordered.map(tool => replacement.get(tool) || tool), ...afterWindow], folded };
  }

  const _MCP_SAY = {
    task_options: '看了看有哪些执行机和流程',
    task_propose: '提议了一条需求',
    task_create: '建了一条需求',
    task_list: '查了我名下的需求',
    task_get: '看了那条需求的详情',
    task_update: '改了那条需求',
  };

  function _friendlyTool(t) {
    if (t.name === 'generate_image') return { name: '图片生成', say: t.state === 'running' ? '正在生成图片…' :
      t.isError ? '图片生成未完成' : '图片已生成' };
    const cmd = String((t.args && (t.args.command || t.args.cmd)) || '');
    /*
     * Allow a closing quote after .mjs so quoted command paths containing spaces still match.
     */
    const m = cmd.match(/mcp\.mjs["']?\s+(\w+)(?:\s+(\S+))?(?:\s+(\w+))?/);
    if (!m) return null;
    if (m[1] === 'call') return { name: 'SoduWork', say: _MCP_SAY[m[3]] || ('调了 ' + (m[3] || '一个工具')) };
    if (m[1] === 'list') return { name: 'SoduWork', say: '看了看有哪些工具可用' };
    if (m[1] === 'servers') return { name: 'SoduWork', say: '看了看接了哪些外部系统' };
    return null;
  }

  function _toolBody(t) {
    const raw = t.state === 'running' ? t.partial : t.result;
    if (raw) return '<span data-user-content>' + ctx.esc(raw) + '</span>';
    const fallback = t.state === 'running' ? '正在执行…' : '（没有输出）';
    return global.SoduWorkI18n?.html(fallback, fallback) || ctx.esc(fallback);
  }

  function _toolHtml(t) {
    const open = ctx._openTool.has(t.id);
    const hydrate = open;
    const kind = (global.ChatTools && global.ChatTools.render) ? global.ChatTools.render(t) : null;
    if (kind?.summaryOnly) return '<div class="ntool ' + t.state + '" data-tool-node="' + ctx.esc(t.id) + '">' +
      '<div class="ntool-head ntool-summary">' + (global.ChatTools?.icon ? ChatTools.icon(t) : '') +
      '<span class="ntool-name">' + ctx.esc(kind.title) + '</span>' +
      '<span class="ntool-args"' + (kind.localizedSub ? '' : ' data-user-content') + '>' + (kind.subHtml || ctx.esc(kind.sub || '')) + '</span></div></div>';
    if (kind) {
      /* Open write/edit cards in the data-tool-side pane rather than inline. */
      return '<div class="ntool ' + t.state + (kind.setup ? ' ntool-setup' : '') + (open && !kind.readSnapshot ? ' open' : '') + '"' + (kind.side ? ' data-tool-side="1"' : '') + ' data-tool-node="' + ctx.esc(t.id) + '">' +
        '<button class="ntool-head" data-tool="' + ctx.esc(t.id) + '" title="' + ctx.esc(kind.tip || '') + '">' +
          (global.ChatTools?.icon ? ChatTools.icon(t) : '') +
          "<span class=\"ntool-name\">" + ctx.esc(kind.title) + '</span>' +
          '<span class="ntool-args' + (kind.file ? ' ntool-file' : '') + '"' + (kind.localizedSub ? '' : ' data-user-content') + '>' + (kind.subHtml || ctx.esc(kind.sub || '')) + '</span>' +
          '<svg class="ntool-caret" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>' +
        '</button>' +
        (kind.readSnapshot ? '' : '<div class="ntool-body rich">' + (hydrate && !kind.side ? (global.ChatToolDetails?.bodyHtml(ctx, t, kind) ?? kind.body) : '') + '</div>') + '</div>';
    }
    const nice = _friendlyTool(t);
    if (nice) {
      return '<div class="ntool ' + t.state + (open ? ' open' : '') + '" data-tool-node="' + ctx.esc(t.id) + '">' +
        '<button class="ntool-head" data-tool="' + ctx.esc(t.id) + '">' +
          (global.ChatTools?.icon ? ChatTools.icon(t) : '') +
          "<span class=\"ntool-name\">" + ctx.esc(nice.name) + '</span>' +
          '<span class="ntool-args">' + ctx.esc(nice.say) + '</span>' +
          '<svg class="ntool-caret" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>' +
        '</button>' +
        '<div class="ntool-body">' + (hydrate
          ? _toolBody(t)
          : '') + '</div></div>';
    }
    const args = t.args ? JSON.stringify(t.args) : '';

    return '<div class="ntool ' + t.state + (open ? ' open' : '') + '" data-tool-node="' + ctx.esc(t.id) + '">' +
      '<button class="ntool-head" data-tool="' + ctx.esc(t.id) + '">' +
        (global.ChatTools?.icon ? ChatTools.icon(t) : '') +
        '<span class="ntool-name"' + (t.name ? ' data-user-content' : '') + '>' + ctx.esc(t.name || '工具') + '</span>' +
        '<span class="ntool-args" data-user-content>' + ctx.esc(args.length > 120 ? args.slice(0, 120) + '…' : args) + '</span>' +
        '<svg class="ntool-caret" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>' +
      '</button>' +
      '<div class="ntool-body">' + (hydrate ? _toolBody(t) : '') + '</div></div>';
  }

  function pendingUserText(snapshot) {
    const recovery = snapshot?.historyRecovery;
    return snapshot?.localReplica === true && snapshot.execution?.canContinueOnDevice === true &&
      recovery?.reasonCode === 'HISTORY_UNDISPATCHED_USER_TAIL' && typeof recovery.pendingUserText === 'string'
      ? recovery.pendingUserText : '';
  }

  function _render() {
    const el = ctx._mount();
    if (!el) return;
    global.SoduWorkCreation?.resume(ctx);
    const draft = ctx._composerRework?.();
    let reworkMode = el.querySelector('[data-chat-rework]');
    if (draft && !reworkMode) {
      el.querySelector('.nbox')?.insertAdjacentHTML('afterbegin',
        '<div class="nchat-rework-mode" data-chat-rework hidden>' +
        '<span>返修草稿</span><span data-chat-rework-title></span>' +
        '<button type="button" data-close-chat-rework>退出返修</button></div>');
      reworkMode = el.querySelector('[data-chat-rework]');
    }
    if (reworkMode) {
      reworkMode.hidden = !draft;
      const title = reworkMode.querySelector('[data-chat-rework-title]');
      if (title) title.textContent = draft ? ctx._collabTasks?.get(draft.taskId)?.task?.title || '' : '';
    }
    const input = el.querySelector('#nchatInput');
    const viewOnly = ctx._snap?.localReplica === true && ctx._snap.execution?.canContinueOnDevice !== true;
    const relocating = global.ChatStatus?.needsWorkspaceRelocation?.(ctx._snap) === true;
    const historyContinuation = global.ChatStatus?.canSendHistoryDraft?.(ctx._snap) === true;
    const remoteWorkflow = !historyContinuation && ctx._snap?.cloudHandoff?.workflow === true;
    const remoteReadOnly = !historyContinuation && ctx._snap?.cloudHandoff?.canSend === false;
    const localWorkflowContinuation = !viewOnly && !remoteWorkflow && !remoteReadOnly &&
      global.PluginDebugCard?.canContinue?.(ctx._ref) === true;
    const remoteRetry = ctx._snap?.cloudHandoff?.workflowRecovery?.canRetry === true;
    const archiveReadOnly = viewOnly && !historyContinuation && !relocating && !remoteWorkflow && !remoteReadOnly;
    if (el.dataset) {
      // Keep a text-only draft while the user finds the original folder.
      // Only a subsequent explicit send may submit it after relocation.
      el.dataset.historyContinuation = String(historyContinuation || relocating);
      el.dataset.workspaceRelocation = String(relocating);
      el.dataset.emptyHistoryComposer = String(archiveReadOnly && !input?.value && !ctx._messageAttachments?.names?.()?.length);
      el.dataset.remoteWorkflow = String(Boolean(remoteWorkflow));
      el.dataset.workflowContinuation = String(localWorkflowContinuation);
      el.dataset.showComposerPlaceholder = String(Boolean(ctx._snap?.messages?.length || viewOnly ||
        historyContinuation || remoteWorkflow || remoteReadOnly || localWorkflowContinuation));
    }
    if (input) {
      const disabled = remoteWorkflow ? !remoteRetry : remoteReadOnly || archiveReadOnly;
      const source = remoteWorkflow || remoteReadOnly
        ? remoteRetry ? '补充说明后重试远程执行…' : '可在需求详情查看远程执行状态'
        : disabled ? '' : relocating ? '可先编辑草稿，重新定位工作目录后再发送…' : historyContinuation
          ? ctx._snap.historyRecovery?.reasonCode === 'HISTORY_CACHED_TASK_COPY' ? '发送后将新建对话…' : '发送后将在新对话中继续…'
          : localWorkflowContinuation ? '发送「继续」接着执行…' : '接着说…';
      const placeholder = uiText(source);
      if (input.dataset && input.dataset.placeholderSource !== source) input.dataset.placeholderSource = source;
      if (input.disabled !== disabled) input.disabled = disabled;
      if (input.placeholder !== placeholder) input.placeholder = placeholder;
    }
    global.ChatCloudHandoff?.sync(el, ctx._snap);
    global.AccessControls?.sync(el, ctx._ref, ctx._snap, ctx.esc, button =>
      ctx._answerUi('permission', button.dataset.uiValue, button));
    syncQuestion(el);
    const turnState = (ctx._snap?.execution || {}).turnQueue || {};
    (turnState.tasks || []).forEach(row => {
      const entry = ctx._collabTasks.get(String(row.taskId));
      if (entry) {
        const previous = entry.queueState;
        entry.nativeTurn = true; entry.queueState = row.status;
        if (previous !== row.status) ctx._setCollabEntryStatus(entry, row.status, row.status === 'completed' ? 'complete' : 'execute');
        else if (entry.controller) entry.controller.update({ status: row.status, phase: row.status === 'completed' ? 'complete' : 'execute' });
      }
    });
    ((ctx._snap?.execution || {}).taskExecutions || []).forEach(value => {
      const entry = ctx._collabTasks.get(String(value.taskId));
      if (!entry) return;
      entry.controlledTurn = true; entry.controlledExecution = value;
      const receipt = (turnState.tasks || []).find(row => row.taskId === value.taskId);
      entry.queueState = receipt && /^(completed|failed|stopped|cancelled)$/.test(receipt.status) ? receipt.status : value.status;
      if (entry.controller) entry.controller.setExecution(value.run || value, value.runId);
    });
    // Picker actions are independent of transcript changes. The streaming fast
    // path (and an empty conversation) must still paint open/load/close updates.
    if (ctx._collabView) ctx._collabView.render(ctx._collabState());
    global.PluginDebugCard?.reconcile?.(ctx._ref);
    if (!ctx._snap) return;
    const scroll = el.querySelector('#nchatScroll');
    const list = el.querySelector('#nchatList');
    acceptance.bind(list);
    const scrollState = _ensureScrollFollow(el);
    /* Follow streaming output until the user scrolls upward; preserve their reading position afterward. */
    const stick = scrollState ? scrollState.follow : _nearBottom(scroll);

    const parts = [];
    const allMessages = Array.isArray(ctx._snap.messages) ? ctx._snap.messages : [];
    // Keep the reader's older page mounted while new messages arrive below it.
    // Never shrink an explicitly widened window; cap automatic growth only.
    const historyStart = Number(ctx._snap.history?.messageStart) || 0;
    if (lastList === list && !stick && historyStart >= lastHistoryStart && allMessages.length > lastMessageCount) {
      ctx._messageWindowSize = growMessageWindow(ctx._messageWindowSize, allMessages.length - lastMessageCount);
    }
    lastList = list; lastMessageCount = allMessages.length; lastHistoryStart = historyStart;
    const windowSize = Math.max(80, Number(ctx._messageWindowSize) || 80);
    const messageStart = Math.max(0, allMessages.length - windowSize);
    ctx._alignEarlier?.(ctx._snap, ctx._snap.history?.messageIndices?.[messageStart] ?? historyStart + messageStart);
    const workCards = ctx._workCards?.timeline?.(allMessages, messageStart) || [];
    const approvalCards = acceptance.timeline(ctx._collabEntries(), allMessages, messageStart);
    const nextApprovalMarkup = JSON.stringify(approvalCards);
    if (nextApprovalMarkup !== approvalMarkup) liveStreamShape = null;
    approvalMarkup = nextApprovalMarkup;
    const appendApprovals = index => {
      for (const card of approvalCards) if (card.index === index) {
        if (taskStreams.has(card.taskId) && !taskAnchors.has(card.taskId)) {
          parts.push(taskStreams.get(card.taskId)); taskStreams.delete(card.taskId);
        }
        if (legacyStreams.has(card.taskId)) {
          parts.push(legacyStreams.get(card.taskId)); legacyStreams.delete(card.taskId);
        }
        parts.push(card.html);
      }
    };
    const appendWorkCards = index => {
      for (const card of workCards) if (card.index === index) parts.push(
        '<section data-chat-node="work-card:' + ctx.esc(card.id) + '" data-work-card-slot="' + ctx.esc(card.id) + '"></section>');
      if (index < allMessages.length) appendApprovals(index);
    };
    if (ctx._pending && _pendingIsConfirmed(allMessages)) {
      ctx._pending = ''; ctx._pendingPlugins = []; ctx._pendingBaseline = null;
    }
    const allTools = global.ChatTools?.displayTools?.(ctx._snap) || ctx._snap.tools || [];
    ctx._liveTextKey = '';
    if (ctx._snap.status === 'streaming' && !ctx._pending) {
      const index = allMessages.length - 1;
      const message = allMessages[index];
      const blocks = Array.isArray(message?.blocks) ? message.blocks : [];
      const blockIndex = blocks.length - 1;
      if (message?.role === 'assistant' && message.done !== true &&
          blocks[blockIndex]?.kind === 'text' && blocks[blockIndex].done !== true) {
        ctx._liveTextKey = index + ':' + blockIndex;
      }
    }
    ctx._renderQueue(el);
    // _pullOuts replaces the array only when the authorized index changes.
    // Ordinary structural updates and token paints need no extra DOM scan.
    const hadPublications = publishedFiles.length > 0;
    if (publicationIndex !== ctx._outs) {
      publicationIndex = ctx._outs;
      publishedFiles = (publicationIndex || []).filter(file => file.taskId && file.publishedTurnId);
      liveStreamShape = null; // New local files also need live links and a refreshed workbench.
    }
    // One index per frame, rather than rescanning the transcript DOM for every
    // work card. Missing slots still force the full structural renderer.
    const mountedCardIds = workCards.length
      ? new Set([...list.children].map(node => node.dataset.workCardSlot)) : null;
    if (!mountedCardIds || workCards.every(card => mountedCardIds.has(card.id))) {
      if (_patchLiveStream(list, ctx._snap, allMessages, allTools)) {
        _renderContextMeta(el);
        if (scrollState && scrollState.follow) _followLatest(scrollState, false);
        else _updateScrollButton(scrollState);
        return;
      }
    }
    const visibleMessages = allMessages.slice(messageStart).map((message, offset) => ({
      message, index: messageStart + offset,
    }));
    // A single visible message may own hundreds of receipts. Keep it intact
    // when paging and retain active operations that started on an older page.
    const visibleTools = messageStart ? allTools.filter(tool =>
      (Number(tool.after) || 0) >= messageStart || tool.state === 'running') : allTools;
    streamMarkup = new WeakMap(); // The full renderer may replace cached node contents.
    const history = ctx._snap.history || {};
    if (messageStart > 0 || history.truncated) {
      parts.push('<span hidden data-chat-node="history-older" data-load-older></span>');
    }
    if (history.toolPageBefore && global.ChatToolDetails) parts.push(global.ChatToolDetails.earlierButton(ctx._snap));
    const goalMode = ctx._sessionOptions.intent === 'goal' || ctx._sessionOptions.mode === 'goal';
    const snapshotTools = (ctx._snap && ctx._snap.tools) || [];
    _syncComputerGlow(snapshotTools.some((tool) => tool && tool.state === 'running' && _computerTool(tool)));
    const seenTools = [];
    const st = ctx._snap.status;
    const quality = ((ctx._snap.execution || {}).quality) || {};
    const harness = ((ctx._snap.execution || {}).harness) || {};
    const qualityBusy = ['executing', 'implementing', 'reviewing', 'repairing'].includes(quality.phase);
    const execution = ctx._snap.execution || {};
    const busy = global.ChatStatus && typeof global.ChatStatus.runtimeBusy === 'function'
      ? global.ChatStatus.runtimeBusy(ctx._snap, ctx._pending, ctx._pendingSentAt)
      : st === 'streaming' || Boolean(execution.running) || !!ctx._pending || qualityBusy;
    ctx._syncThinkingClock(busy);
    const paused = Boolean(execution.limitRequest);
    const budgetStopped = Boolean(execution.stopped && !paused);
    // Length truncation resumes within the same send; suppress premature error banners while execution is still active.
    const quotaBlocked = Boolean(global.SoduWorkQuota?.detail(ctx._snap));
    const savedRecoveryEnded = st === 'idle' && ctx._snap.localReplica && !busy &&
      !ctx._snap.historyRecovery?.incomplete && !ctx._snap.historyRecovery?.reasonCode &&
      !(history.messageEnd < history.totalMessages) && endedReasoningRecovery(ctx._snap, allMessages.length - 1);
    const outputIncomplete = (st === 'incomplete' || savedRecoveryEnded) && !ctx._pending && !execution.running && !quotaBlocked;
    const runtimeFailed = st === 'failed' || st === 'unreachable' || st === 'no-output' || outputIncomplete;
    const failed = !quotaBlocked && (runtimeFailed || budgetStopped || quality.phase === 'blocked');
    const cutTurn = ctx._snap.devicePage && history.messageEnd < history.totalMessages && !history.nextIsUser;
    const finalReplies = _finalReplyIndexes(allMessages, allTools, !cutTurn && !ctx._pending && !execution.running && !qualityBusy && !paused && !failed &&
      !ctx._snap.pendingUi && (!st || st === 'idle'));
    // Before the new user message is echoed, the previous completed answer
    // still belongs to history, even though the optimistic turn is busy.
    const nextOutputScope = JSON.stringify([ctx._ref, global.SoduWorkAPI?.taskStorageKey?.('ops') || '']);
    if (ctx._pending && outputScope === nextOutputScope) {
      list.querySelectorAll('[data-delivery-final="true"][data-chat-node]').forEach(node => {
        const match = /^message:(\d+)$/.exec(node.dataset.chatNode || '');
        if (match && allMessages[Number(match[1])]?.role === 'assistant' &&
            node.dataset.messageOwner === _messageOwner(Number(match[1]))) finalReplies.add(Number(match[1]));
      });
    }
    // A terminal marker belongs to its original turn even after a later reply.
    // Partial output must not become a completed delivery when history reopens.
    for (const index of finalReplies) {
      const absolute = ctx._snap.history?.messageIndices?.[index] ??
        ((Number(ctx._snap.history?.messageStart) || 0) + index);
      if ((ctx._snap.turnMetrics || []).some(row => row.outcome &&
          absolute >= row.fromMessage && absolute <= row.toMessage)) finalReplies.delete(index);
    }
    const summaryTurns = turnSummary?.prepare(ctx._snap, finalReplies) || new Map();
    const shownSummaries = new Set();
    const appendSummary = index => {
      const turn = summaryTurns.get(index);
      if (!turn || shownSummaries.has(turn.key)) return;
      shownSummaries.add(turn.key);
      // Reopening a saved session resets its runtime clock. In that case the
      // latest saved reply is historical too and must use persisted timing.
      const latest = !ctx._pending && turn.to === allMessages.length - 1 &&
        Number.isFinite(execution.elapsedMs) && execution.elapsedMs > 0;
      parts.push(turnSummary.html(turn, latest ? ctx._turnMetricsHtml?.(false) : ''));
    };
    const elapsedMinutes = Math.max(0, Math.floor(Number(execution.elapsedMs || 0) / 60000));
    const goalDetail = execution.active
      ? ('已运行 ' + elapsedMinutes + ' 分钟 · ' + Number(execution.step || 0) + ' 项操作')
      : '';
    const scoreDetail = harness.score && Number.isFinite(Number(harness.score.total))
      ? ('质量 ' + Number(harness.score.total) + '/' +
        Number(harness.score.threshold || harness.qualityThreshold || 85)) : '';
    const latest = allMessages.findLast((message) => message.role === 'user' || message.role === 'assistant');
    const answered = latest && latest.role === 'assistant' && (latest.blocks || [])
      .some((block) => block.kind === 'text' && String(block.text || '').trim());
    const goalReady = !busy && !paused && !failed && answered &&
      (!quality.required || quality.phase === 'reviewed');
    const progressRows = ChatTools.goalProgressRows(goalMode, harness, quality, goalReady);
    const progressState = { index: 0 };
    let firstUser = !allMessages.slice(0, messageStart).some(m => m.role === 'user');
    const keyed = (html, key, index) => String(html).replace('<div class="nmsg',
      '<div data-chat-node="' + ctx.esc(key) + '"' + (index === undefined ? '' : ' data-message-owner="' + _messageOwner(index) + '"') + ' class="nmsg');
    const userHtml = (message, key, index, deliveryUnconfirmed = false) => {
      const goal = firstUser && (ctx._sessionOptions.intent === 'goal' || ctx._sessionOptions.mode === 'goal')
        ? ctx._sessionOptions : {};
      firstUser = false;
      const html = userMessageHtml(message, goal, deliveryUnconfirmed);
      return keyed(html, key, index);
    };

    const taskAnchors = new Map(), taskStreams = new Map(), legacyStreams = new Map();
    allMessages.forEach((m, mi) => {
      if (m.role !== 'user') return;
      if (m.taskId) taskAnchors.set(m.taskId, mi);
      else {
        const matching = ctx._collabEntries().filter(entry => entry.controlledTurn &&
          ['需求：', '任务：'].some(prefix => String(m.text || '').startsWith(prefix + entry.task.title + '\n')));
        if (matching.length === 1) taskAnchors.set(matching[0].taskId, mi);
      }
    });
    const anchoredTaskByMessage = new Map(Array.from(taskAnchors, ([id, mi]) => [mi, id]));
    if (global.TaskExecutionStream) ctx._collabEntries().filter(entry => entry.controlledTurn).forEach(entry => {
      // New executions are already ordinary messages/tools. Only old archives
      // need the legacy detail-stream projection (otherwise every reply doubles).
      if ((entry.controlledExecution || {}).sameMessageStream ||
        allMessages.some(m => m.taskId === entry.taskId && m.taskOutputKey)) return;
      const active = (entry.controlledExecution || {}).run || {};
      const sessions = active.items ? [active] :
        (entry.transcripts ? [...entry.transcripts.values()] : []);
      taskStreams.set(entry.taskId, sessions.filter(run => run.items && run.items.length).map(run =>
        '<div data-chat-node="task-stream:' + ctx.esc(entry.taskId + ':' + (run.ref || run.id)) +
        '" data-task-stream="' + ctx.esc(entry.taskId) + '" data-task-run="' + ctx.esc(run.ref || run.id || '') + '" data-delivery-final="' + ['completed', 'done', 'idle'].includes(run.status || run.state) + '">' + TaskExecutionStream.rowsHtml(run.items, run.status) + '</div>').join(''));
    });
    // Legacy archives without native message anchors follow their first approval slot.
    if (global.TaskExecutionStream) ctx._collabEntries().forEach(entry => {
      if (entry.executionElsewhere || entry.controlledTurn || entry.nativeTurn ||
          allMessages.some(message => message.taskId === entry.taskId && message.taskOutputKey)) return;
      const state = entry.controller?.snapshot();
      if (!state?.events?.length) return;
      legacyStreams.set(entry.taskId, '<div data-chat-node="task-stream:' + ctx.esc(entry.taskId) +
        '" data-task-stream="' + ctx.esc(entry.taskId) + '" data-delivery-final="' + ['completed', 'done', 'idle'].includes(state.status) + '">' +
        TaskExecutionStream.rowsHtml(state.events, state.status) + '</div>');
    });
    const boundaries = new Set([...workCards, ...approvalCards].map(card => card.index));
    // Goal turns use the same reasoning-aware command timeline as ordinary turns.
    // Tool-only thinking messages fold into their related activity batch while
    // raw messages and tool receipts remain available through expansion.
    const { tools: renderTools, folded } = _commandTimeline(ctx._snap, visibleTools, {
      start: messageStart, boundaries,
    });
    const toolsByMessage = new Map();
    renderTools.forEach((tool) => {
      const after = Math.max(0, Number(tool && tool.after) || 0);
      const rows = toolsByMessage.get(after) || [];
      rows.push(tool); toolsByMessage.set(after, rows);
    });
    const latestUser = allMessages.findLastIndex(message => message.role === 'user');
    const atHistoryEnd = !(history.messageEnd < history.totalMessages);
    const pendingHistoryText = atHistoryEnd ? pendingUserText(ctx._snap) : '';
    const preflight = ctx._sendPreflight;
    const historyMessage = preflight?.historyMessage && preflight.view === ctx._viewEpoch &&
      preflight.scope === ctx._draftScopeEpoch && preflight.owner === ctx._draftOwnerScope() ? preflight.historyMessage : null;
    const unconfirmedTailInMessages = atHistoryEnd && ctx._snap.localReplica === true &&
      ctx._snap.historyRecovery?.reasonCode === 'HISTORY_UNCONFIRMED_USER_TAIL';
    // Compact pages have no runtime clock. Only a completed turn's saved
    // summary can report its duration. Keep live and failure states intact.
    const turnMetrics = () => !busy && !failed && st === 'idle' && (ctx._snap.devicePage ||
      ctx._snap.historyRecovery?.reasonCode === 'HISTORY_RETIRED_TOOL_RECEIPT')
      ? '' : ctx._turnMetricsHtml?.(busy, savedRecoveryEnded) || '';
    /* A freshly sent goal can be acknowledged by a tool event before the
       native snapshot persists its user message.  Render the optimistic
       bubble first so an early progress row cannot appear above the prompt. */
    let pendingRendered = false;
    const appendPending = () => {
      if (!ctx._pending || pendingRendered) return;
      parts.push(userHtml({ text: ctx._pending, attachments: ctx._pendingAttachmentNames,
        plugins: ctx._pendingPlugins, sentAt: ctx._pendingSentAt }, 'message:pending'));
      parts.push(turnMetrics());
      pendingRendered = true;
    };
    if (!allMessages.length) appendWorkCards(0);
    if (ctx._pending && allMessages.length === 0 && !approvalCards.length && !pendingHistoryText) appendPending();
    // One identity stack per user turn, including tool-only participants.
    const crewOf = global.ChatCrew || null;
    const turnCrews = crewOf?.turnsOf(allMessages, allTools, st === 'streaming');
    const agents = global.AgentBrand?.transcript({
      turnScoped: true,
      crewHtml: (source, anchor) => {
        if (!crewOf || !turnCrews) return null;
        const mi = /^message:(\d+)(?::|$)/.exec(String(anchor || ''));
        const turn = (mi && turnCrews.byMessage[Number(mi[1])]) || turnCrews.tail;
        const stack = crewOf.stackHtml(source, null, turn);
        if (!stack.html) return null;
        // Preserve the primary run's detail link, or the sole task run when an
        // ordinary preface led the turn. Never invent ownership from the selected agent.
        stack.runId = turn.runs.has(source.runId) ? source.runId
          : turn.runs.size === 1 ? turn.runs.keys().next().value : '';
        stack.taskId = String(turn.runs.get(stack.runId) || '');
        return stack;
      },
    });
    const pluginsByReply = new Map();
    let turnPlugins;
    allMessages.forEach((message, index) => {
      if (message.role === 'user') turnPlugins = message.plugins || [];
      else pluginsByReply.set(index, turnPlugins);
    });
    // A still-running tool from an older, windowed-out turn remains visible,
    // but must not acquire the newest turn's identity just because it is retained.
    const turnAt = index => turnCrews?.byMessage[index] ||
      allMessages.findLastIndex((message, at) => at <= index && message.role === 'user');
    const priorTools = renderTools.filter(tool => tool.state === 'running' &&
      (tool.after || 0) < messageStart && turnAt(tool.after || 0) !== turnAt(messageStart))
      .sort((a, b) => (a.after || 0) - (b.after || 0));
    for (let start = 0; start < priorTools.length;) {
      const tool = priorTools[start], turn = turnAt(tool.after || 0);
      let end = start + 1;
      while (end < priorTools.length && turnAt(priorTools[end].after || 0) === turn) end++;
      agents?.breakRun();
      (agents ? agents.appendTools.bind(null, ChatTools.appendTimeline) : ChatTools.appendTimeline)(parts,
        priorTools.slice(start, end), seenTools, 'message:' + (tool.after || 0), goalMode, _toolHtml, ctx._openToolGroup, progressRows, progressState);
      start = end;
    }
    if (priorTools.length) agents?.breakRun();
    if (!ctx._pending && latestUser < messageStart && latestUser >= 0 && !summaryTurns.has(messageStart)) parts.push(turnMetrics());
    visibleMessages.forEach(({ message: m, index: mi }) => {
      if (ctx._snap?.localReplica && m.historyTranscriptBoundary) {
        parts.push('<div class="nruntime-notice is-info" data-chat-node="history-source:' + mi + '">' +
          ctx.esc(uiText('以下是本机保存的对话，与上方执行记录存在差异')) + '</div>');
      }
      appendWorkCards(mi);
      if (m.role === 'user') {
        agents?.breakRun?.();   // turn boundary: next turn's same-run messages repaint the crew head; tool-group dedup resets too
        agents?.before(parts, null, 'message:' + mi);
        parts.push(userHtml(m, 'message:' + mi, mi,
          unconfirmedTailInMessages && mi === allMessages.length - 1));
        appendSummary(mi);
        if (!ctx._pending && mi === latestUser && !summaryTurns.has(mi)) parts.push(turnMetrics());
      } else {
        appendSummary(mi);
        const inner = (folded.has(mi) ? '' :
          (m.blocks || []).map((b, blockIndex) => _blockHtml(mi, b, blockIndex)).join('')) + historyOmission(m);
        const lastTool = summaryTurns.get(mi)?.lastToolBlock ?? -1;
        const reply = (m.blocks || []).filter((block, index) => block.kind === 'text' &&
          (!finalReplies.has(mi) || index > lastTool)).map(block => block.text || '').join('\n\n');
        const footer = finalReplies.has(mi) && reply.trim() ? _messageFooter(m, reply, lastTool, _messageOwner(mi)) : '';
        if (inner) agents?.before(parts, m.sourceAgent, 'message:' + mi, true);
        if (inner) parts.push('<div class="nmsg ai"' + installOnly(pluginsByReply.get(mi), ctx._snap?.history) + ' data-streaming="' + (st === 'streaming' && ctx._liveTextKey.startsWith(mi + ':')) + '" data-delivery-final="' + finalReplies.has(mi) + '" data-delivery-current="' + (mi > latestUser && !ctx._pending) + '" data-output-task="' + ctx.esc(m.taskId || '') + '" data-message-owner="' + _messageOwner(mi) + '" data-chat-node="message:' + mi + '">' + inner + footer + '</div>');
      }
      /* Tools may anchor to the previous visible user after internal review messages are hidden; preserve their chronological placement. */
      const mine = toolsByMessage.get(mi) || [];
      (agents ? agents.appendTools.bind(null, ChatTools.appendTimeline) : ChatTools.appendTimeline)(parts, mine, seenTools, 'message:' + mi, goalMode, _toolHtml, ctx._openToolGroup,
        progressRows, progressState);
      const taskAtMessage = anchoredTaskByMessage.get(mi);
      if (taskAtMessage && taskStreams.has(taskAtMessage)) {
        parts.push(taskStreams.get(taskAtMessage)); taskStreams.delete(taskAtMessage);
      }
      if (m.role === 'assistant' && finalReplies.has(mi)) {
        const cards = pluginBadges?.cards(pluginsByReply.get(mi)) || '';
        if (cards) parts.push('<div class="nmessage-app-cards" data-chat-node="application:' + mi + '">' + cards + '</div>');
      }
    });
    /* Append tools whose after index exceeds the current message count; events may arrive before messages. */
    if (allMessages.length) appendWorkCards(allMessages.length);
    const tail = renderTools.filter((t) => !priorTools.includes(t) && ((t.after || 0) >= allMessages.length ||
      (t.state === 'running' && (t.after || 0) < messageStart)));
    (agents ? agents.appendTools.bind(null, ChatTools.appendTimeline) : ChatTools.appendTimeline)(parts, tail, seenTools, 'tail', goalMode, _toolHtml, ctx._openToolGroup,
      progressRows, progressState);
    ChatTools.appendGoalProgress(parts, progressRows, progressState, Infinity);

    // Task runs use the existing task/chat renderer and the same message list.
    // Commands retain only their status; each task has its own stable transcript key.
    if (global.TaskExecutionStream) ctx._collabEntries().forEach(entry => {
      if (entry.executionElsewhere) return;
      if (entry.controlledTurn) {
        if (taskAnchors.has(entry.taskId) && taskAnchors.get(entry.taskId) < messageStart) return;
        if (taskStreams.has(entry.taskId)) {
          parts.push(taskStreams.get(entry.taskId)); taskStreams.delete(entry.taskId);
        }
        return;
      }
      if (legacyStreams.has(entry.taskId)) {
        parts.push(legacyStreams.get(entry.taskId)); legacyStreams.delete(entry.taskId);
      }
    });

    // The final slot follows tools and legacy execution projections as well as ordinary replies.
    appendApprovals(allMessages.length);
    ctx._collabEntries().forEach(entry => {
      if (entry.executionElsewhere || !global.TaskTraceApproval || !entry.trace) return;
      const run = (entry.controlledExecution || {}).run || {};
      const failed = entry.controlledTurn && run.state === 'failed';
      if (!failed) return;
      parts.push('<div class="nchat-task-confirmation" data-chat-node="task-confirmation:' + ctx.esc(entry.taskId) +
        '" data-task-confirmation="' + ctx.esc(entry.taskId) + '">' +
        (failed ? '<section class="tfd-inline-approval is-bad"><header><b>这一步没有完成</b></header>' +
          '<p>后续需求继续等待。检查失败原因后，可以重试当前步骤。</p><div class="tfd-inline-actions">' +
          '<button type="button" data-chat-workflow-retry="' + ctx.esc(entry.taskId) + '">重试本步骤</button>' +
          '<button type="button" data-task-receipt="' + ctx.esc(entry.taskId) + '">查看详情</button></div></section>' : '') + '</div>');
    });
    // An unsent historical tail belongs in the transcript UI only. The native
    // snapshot remains authoritative for summaries, tools and the next send.
    if (pendingHistoryText && pendingHistoryText !== ctx._pending && pendingHistoryText !== historyMessage?.text) {
      parts.push(userHtml({ text: pendingHistoryText }, 'history-unconfirmed-user', undefined, true));
    }
    const runtimeNotices = (Array.isArray(ctx._snap.notices) ? ctx._snap.notices : [])
      .filter((item) => item && String(item.message || '').trim());
    const latestNotice = runtimeNotices[runtimeNotices.length - 1];
    if (latestNotice) {
      const noticeLevel = /error|danger/i.test(String(latestNotice.level || '')) ? 'error'
        : /warn/i.test(String(latestNotice.level || '')) ? 'warning' : 'info';
      parts.push('<div data-chat-node="runtime-notice" class="nruntime-notice is-' +
        noticeLevel + '" aria-live="polite"><span aria-hidden="true"></span><p>' +
        ctx.esc(String(latestNotice.message || '').slice(0, 360)) + '</p></div>');
    }

    /* Remove the optimistic copy when the main process echoes the message. */
    if (ctx._pending && _pendingIsConfirmed(allMessages)) {
      ctx._pending = '';
      ctx._pendingPlugins = []; ctx._pendingBaseline = null;
    }
    if (!ctx._pending && ctx._pendingAttachmentNames.length) {
      ctx._pendingAttachmentNames = [];
    }
    if (ctx._pending && !pendingRendered) {
      appendPending();
    } else if (!ctx._pending && historyMessage) {
      parts.push(userHtml(historyMessage, 'message:preflight'));
    } else if (latestUser < 0 && allMessages.length && !summaryTurns.has(allMessages.length - 1)) parts.splice(parts[0]?.includes('nchat-agent-source') ? 1 : 0, 0, turnMetrics());

    if (global.WorkIntent) WorkIntent.showGoal(el, ctx._sessionOptions, 'nchat', {
      busy, paused, failed, ready: goalReady,
      phases: harness.phases, phase: harness.phase,
      canContinue: execution.canContinue === true || (paused &&
        (!execution.limitRequest || execution.limitRequest.canContinue !== false)),
      actionPending: Boolean(ctx._goalActionPending),
      detail: paused ? execution.limitRequest.reason
        : budgetStopped ? execution.reason
          : (quality.phase === 'reviewed' && scoreDetail ? scoreDetail : (quality.reason || ctx._snap.statusText || goalDetail)),
      onPause: () => ctx._goalAction('stop'),
      onResume: () => ctx._goalAction('continue'),
      onClear: ctx._removeGoal,
    });
    // A title-only index is not proof that the original transcript is gone.
    const readingBody = ctx._snap.devicePage && ctx._snap.historyRecovery?.bodyMissing && !ctx._snap.workOnly &&
      ctx._ref && ctx._sessionId && ctx._ensure && !(detailRequest?.ref === ctx._ref && detailRequest.done);
    if (readingBody) {
      parts.push('<div data-chat-node="history-loading" class="nchat-opening-status" role="status">' +
        ctx.esc(global.SoduWorkI18n?.t?.('workspace.history.loading', '正在加载…') || '正在加载…') + '</div>');
    } else parts.push(ctx._thinkingStatusHtml(busy || Boolean(historyMessage && preflight.firstStage)));
    /*
     * Display both unreachable errors and runs producing no output, including invalid or
     * unauthorized models rejected upstream without retries.
     */
    parts.push(modelFailure?.html(runtimeFailed && !quotaBlocked && ctx._snap.completion?.modelFailure) || '');
    const pluginAuthorizationBlocked = Boolean(ctx._pluginAuthorization &&
      ['missing', 'readOnlyConflicts', 'unsupported'].some(key =>
        Array.isArray(ctx._pluginAuthorization[key]) && ctx._pluginAuthorization[key].length));
    const missingCapabilityLabels = { browser: '浏览网页', office: 'Office 文档', computer: '操作电脑' };
    const pluginStatus = ctx._pluginAuthorization?.missing?.length
      ? '当前会话没有授权：' + ctx._pluginAuthorization.missing
        .map(id => missingCapabilityLabels[id] || id).join('、') +
        '。请新建会话并开启对应能力后再使用这个插件' : '';
    const sessionOpenFailure = !ctx._ref && Boolean(ctx._sessionId) &&
      Boolean(ctx._snap?.openBlocked || ctx._snap?.sessionOpenCode || ctx._snap?.sessionNotFound);
    const savedNotice = savedRecoveryEnded && (execution.canContinueOnDevice
      ? '模型在生成答复前用完了单次输出额度，自动续接也达到了上限。你可以在当前对话接着说。'
      : '模型在生成答复前用完了单次输出额度，自动续接也达到了上限。');
    const recovery = execution.modelRecovery;
    const canRecover = Boolean(ctx._ref && recovery?.available === true &&
      typeof recovery.id === 'string' && recovery.id.trim() && !execution.readOnly);
    const modelCatalogFailure = String(ctx._snap?.code || '').startsWith('MODEL_CATALOG') ||
      ctx._snap?.failureKind === 'model-catalog';
    const statusText = ctx._snap.statusText;
    // Retryable model errors can outlive the queue entry needed to resume them.
    const interrupted = !canRecover && st === 'unreachable' && typeof statusText === 'string' &&
      statusText.startsWith('模型服务在回答过程中中断了这一轮') &&
      statusText.endsWith('已有内容和工具结果已保留，可恢复这一轮继续。');
    const notice = interrupted ? statusText.replace(/可恢复这一轮继续。$/, '请检查模型服务或配置后再继续。') : statusText;
    const runtimeNotice = budgetStopped ? execution.reason : (pluginStatus || notice || savedNotice ||
      (runtimeFailed ? execution.reason || '本轮执行失败，请检查工作目录和执行底座后重试。' : ''));
    const lastMessage = allMessages.at(-1);
    const usage = lastMessage?.role === 'assistant' ? lastMessage.usage : null;
    const outputTokens = usage?.output ?? usage?.outputTokens ?? usage?.output_tokens ?? usage?.completion_tokens;
    const reasoningStopped = savedRecoveryEnded || ctx._snap.completion?.incompleteReason === 'reasoning-limit';
    const usageNote = reasoningStopped && outputIncomplete && !busy && !budgetStopped && !pluginStatus &&
      Number.isSafeInteger(outputTokens) && outputTokens > 0
      ? ' <span>' + ctx.esc(uiText('末次响应的输出用量')) + ' ' + outputTokens.toLocaleString() + ' tokens</span>' : '';
    parts.push('<div data-chat-node="runtime-error" class="nbad' +
      (!remoteWorkflow && !quotaBlocked && (runtimeFailed || budgetStopped) ? ' show' : '') + '">' +
      '<span class="nbad-copy"><span translate="no" data-runtime-notice="' + ctx.esc(runtimeNotice || '') + '">' +
      ctx.esc((global.ChatStatus?.notice || uiText)(runtimeNotice)) + '</span>' + usageNote + '</span>' +
      (sessionOpenFailure && ctx._snap.sessionOpenCode === 'HISTORY_TOO_LARGE' ?
        '<button type="button" data-new-chat-from-history>' + actionLabel('新建对话') + '</button>' : sessionOpenFailure ?
        '<button type="button" data-session-retry>' + actionLabel(ctx._snap?.sessionOpenCode === 'WORKSPACE_RELOCATION_REQUIRED' ? '重新定位工作目录' : '重新打开会话') + '</button>' :
       modelCatalogFailure && ctx._retryDraft && !pluginAuthorizationBlocked ?
        '<button type="button" data-model-catalog-retry>' + actionLabel('刷新模型并恢复输入') + '</button>' :
       canRecover ?
        '<button type="button" data-model-retry="' + ctx.esc(recovery.id) + '">' + actionLabel(recovery.mode === 'text-summary' ? '切换模型并总结已有结果' : '恢复这一轮') + '</button>' :
        ctx._retryDraft && ctx._pluginAuthorization?.missing?.length
          ? '<button type="button" data-plugin-new-session>' + actionLabel('新建会话并继续') + '</button>'
          : ctx._retryDraft && !pluginAuthorizationBlocked
            ? '<button type="button" data-plugin-retry>' + actionLabel('恢复这一轮') + '</button>' : '') + '</div>');
    if (!busy && !paused && !budgetStopped && !quotaBlocked && !sessionOpenFailure && !pluginAuthorizationBlocked &&
        !ctx._pending && !ctx._snap.pendingUi && !ctx._snap.pendingPermissions?.length &&
        ((failed && ['incomplete', 'unreachable'].includes(st)) || (st === 'idle' && ctx._snap.localReplica)) &&
        floorPlanStarter(ctx._snap, latestUser, ctx._outs || [])) {
      parts.push('<div class="nplan-starter" data-chat-node="local-floor-plan">' +
        '<span>' + ctx.esc(uiText('SoduWork 内置住宅示例')) + '</span>' +
        '<a href="assets/templates/residential-floor-plan.html" download="residential-floor-plan.html">' +
        ctx.esc(uiText('下载可编辑户型草图')) + '</a></div>');
    }
    if (!busy && failed) {
      const selected = ctx._retryDraft?.plugins?.length ? ctx._retryDraft.plugins :
        allMessages[latestUser]?.plugins?.length ? allMessages[latestUser].plugins : ctx._snap.activePlugins || [];
      const cards = pluginBadges?.cards(selected) || '';
      if (cards) parts.push('<div class="nmessage-app-cards" data-chat-node="application:failed">' + cards + '</div>');
    }
    if (ctx._snap.skillFailure?.id) {
      const failureId = ctx.esc(ctx._snap.skillFailure.id);
      parts.push('<div class="nmessage-tools" data-chat-node="skill-failure:' + failureId + '">' +
        '<button type="button" class="ntool-record-link" data-skill-failure="' + failureId +
        '" data-command-owner="' + ctx.esc(global.ChatTools.recordOwner(ctx)) + '">' + uiText('查看技能失败报告') + '</button></div>');
    }
    parts.push(String(_uiHtml(ctx._snap.pendingUi, st)).replace('<div class="nask-ui',
      '<div data-chat-node="runtime-ui" class="nask-ui'));
    /* Append outputs whose after index exceeds the message count rather than dropping early events. */

    const expandedTaskTools = Array.from(list.querySelectorAll(
      '[data-task-stream] .ntool.open[data-dks-node], [data-task-stream] .nthink[data-dks-user-open]'))
      .map(node => [node.closest('[data-task-stream]').dataset.taskStream, node.dataset.dksNode,
        node.classList.contains('open'), node.classList.contains('is-live')]);
    const historyIndexLoading = ctx._snap.localReplica === true && ctx._outAt === '' && typeof ctx._api?.()?.outputs === 'function' &&
      (!ctx._snap.devicePage || (ctx._snap.execution?.canContinueOnDevice && !(detailRequest?.done && detailRequest.ref === ctx._ref)));
    if (historyIndexLoading && ctx._snap.hasArchivedOutputs && !ctx._outs?.length)
      parts.push('<div class="nhistory-outputs-loading" data-chat-node="history-outputs-loading" role="status" aria-label="' +
        ctx.esc(uiText('正在读取成果…')) + '"><span aria-hidden="true"></span></div>');
    const rawMessageHtml = parts.join('');
    /* Structural stream updates retain preceding final cards. Token-only
       updates still use _patchLiveStream above; current files are decorated
       only after the whole turn has settled. */
    const deliverySnapshot = { ...ctx._snap, deliveryPending: Boolean(ctx._pending || ctx._snap?.deliveryPending),
      historyImagesLoading: historyIndexLoading, replyFiles: ctx._replyFiles };
    const settledNow = !global.ChatDeliveries || global.ChatDeliveries.isSettled(deliverySnapshot);
    const restoreReading = _preserveReadingPosition(scroll, list);
    const finishThinkingFold = global.ChatThinkingCollapse?.capture(list, scroll, String(ctx._ref || '') + '|' + nextOutputScope);
    const carriedCards = !settledNow && outputScope === nextOutputScope && global.ChatDecorateCarry ? ChatDecorateCarry.capture(list) : null;
    const messageHtml = global.ChatOutputLinks && (ctx._snap.status !== 'streaming' || global.ChatDeliveries)
      ? ChatOutputLinks.decorate(rawMessageHtml, ctx._outs, ctx._ref, deliverySnapshot, outputScope === nextOutputScope ? list : null) : rawMessageHtml;
    outputScope = nextOutputScope;
    const quotedMediaHint = !settledNow && messageHtml.includes('代码围栏内写');
    const archivedImages = !settledNow && ctx._outs?.some(file => file.versionId && global.ChatOutputLinks?.isImage(file));
    if (global.ChatTools && ChatTools.patchList) ChatTools.patchList(list, messageHtml, {
      preserveDeco: Boolean(carriedCards),
      // Resolve earlier inline declarations before diffing so their decoded
      // pixels survive a later running or incomplete turn.
      prepareFragment: !settledNow && (archivedImages || quotedMediaHint || /data-(?:local-media-declaration|media-candidate|output-image-ref)/.test(messageHtml))
        ? fragment => global.ChatOutputLinks?.restorePreviousImages(fragment, ctx._outs, ctx._ref, deliverySnapshot, quotedMediaHint) : undefined,
    });
    else list.innerHTML = messageHtml;
    modelFailure?.bind(list);
    ctx._workCards?.paint?.();
    if (carriedCards && global.ChatDecorateCarry) ChatDecorateCarry.reconcile(list, ctx._outs, carriedCards, deliverySnapshot);
    if (!settledNow) global.ChatOutputLinks?.failedPluginDrafts?.(list, ctx._outs, ctx._ref, deliverySnapshot);
    if (!settledNow && !deliverySnapshot.cloudHandoff?.taskId && (publishedFiles.length || hadPublications)) {
      global.LibraryTransfer?.decorateOutputs(list, publishedFiles, ctx._ref, deliverySnapshot, publicationIndex || []);
    }
    finishThinkingFold?.();
    turnSummary?.apply(list);
    restoreReading();
    list.querySelectorAll('.nmsg.ai[data-chat-node]').forEach(node => {
      const live = st === 'streaming' && node.dataset.chatNode === 'message:' + ctx._liveTextKey.split(':')[0];
      if (node.dataset.streaming !== String(live)) node.dataset.streaming = String(live);
    });
    list.querySelectorAll('.nthink.is-live .nthink-body').forEach(body => {
      if (!body.dataset.scrollReady) { body.dataset.scrollReady = 'true'; body.scrollTop = body.scrollHeight; }
    });
    list.querySelectorAll('[data-task-confirmation]').forEach(root => {
      const id = root.getAttribute('data-task-confirmation'), entry = ctx._collabTasks.get(id);
      if (!entry || !global.TaskTraceApproval) return;
      acceptance.bindApproval(root, id, entry);
      if (root.dataset.chatBound) return;
      root.dataset.chatBound = '1';
      root.addEventListener('click', async event => {
        const details = event.target.closest('[data-tfd-action="approval"]');
        if (details) { ctx._queueAction('detail', '', id); return; }
        const retry = event.target.closest('[data-chat-workflow-retry]');
        if (!retry || retry.disabled) return;
        retry.disabled = true;
        try {
          const live = ctx._collabTasks.get(id), execution = live && live.controlledExecution || {};
          const nodes = (execution.run || {}).nodes || [];
          const node = nodes.find(x => x.canRetry || x.can_retry);
          const markSent = global.WorkspaceShell?.captureChatSend?.(ctx._sessionId);
          const result = await SoduWorkAPI.retryTaskPluginGate(execution.runId, node && (node.key || node.nodeKey));
          if (result?.ok) markSent?.();
          await ctx._loadCollabTask(id);
        } catch (error) { if (typeof petSay === 'function') petSay(String(error.message || error)); }
        finally { retry.disabled = false; }
      });
    });
    expandedTaskTools.forEach(([taskId, key, open, wasLive]) => {
      const stream = Array.from(list.querySelectorAll('[data-task-stream]')).find(node => node.dataset.taskStream === taskId);
      const card = stream && Array.from(stream.querySelectorAll('[data-dks-node]')).find(node => node.dataset.dksNode === key);
      if (card && (!wasLive || card.classList.contains('is-live'))) {
        card.classList.toggle('open', open);
        if (card.classList.contains('nthink')) card.dataset.dksUserOpen = String(open);
        const toggle = card.querySelector('[data-dks-tool]');
        if (toggle) toggle.setAttribute('aria-expanded', String(open));
        if (open && toggle) global.TaskExecutionStream?.hydrateTool(toggle, ctx._collabEntries());
      }
    });
    if (global.ConversationAttachments && typeof ConversationAttachments.hydrateMessageImages === 'function') {
      ConversationAttachments.hydrateMessageImages(list, { ref: ctx._ref, api: ctx._api() });
    }
    global.ChatMedia?.hydrate(list);
    if (ctx._snap.devicePage) requestDeviceDetails(list, scroll, historyIndexLoading);
    else if (detailRequest) clearDetailRequest();
    if (global.ChatOutputLinks) {
      ChatOutputLinks.hydrateImages(list, ctx._outs || [], { ref: ctx._ref, api: ctx._api() });
      ChatOutputLinks.hydrateVideos(list, ctx._outs || [], { ref: ctx._ref, api: ctx._api() });
    }
    global.ChatDeliveries?.hydrate(list, { ref: ctx._ref, api: ctx._api(), snapshot: ctx._snap });
    global.SoduWorkCreationDialogue?.sync(ctx, list, settledNow && !busy && !failed && !paused &&
      !budgetStopped && !quotaBlocked && !sessionOpenFailure && !pluginAuthorizationBlocked);
    if (global.ChatTools && typeof ChatTools.linkifyOutputs === 'function') {
      ChatTools.linkifyOutputs(list, ctx._outs, String(ctx._ref || '') + '\u0000' + (ctx._outAt || ''), deliverySnapshot);
    }
    ctx._renderTaskStartPrompt();
    ctx._syncSlowStatusTicker(busy && execution.stalled);
    if (global.ChatWorkbench) ChatWorkbench.render(el, ctx._snap, ctx._outs, ctx._replyFiles);
    if (stick && scrollState) _followLatest(scrollState, false);
    else _updateScrollButton(scrollState);

    const canStop = global.ChatStatus?.canStopGeneration?.(ctx._snap) ??
      (['streaming', 'queued'].includes(st) || execution.running === true || execution.waitingForStart === true || qualityBusy);
    ChatTools.paintSendButton(el, busy, ctx._messageAttachments, ctx._stopState, canStop, ctx._sendState);

    if (ctx._snap.modelSelection) ctx._model = ctx._snap.modelSelection.activeModel;
    if (ctx._composerControls) ctx._composerControls.render();
    _renderContextMeta(el);
    liveStreamShape = ctx._snap.status === 'streaming'
      ? _streamStructure(ctx._snap, allMessages, allTools) : null;
  }

  // Usage counters change on provider deltas; update their small view without
  // rebuilding every historical message/tool or disturbing text selection.
  function _renderContextMeta(el) {
    const meta = el.querySelector('#nchatMeta');
    if (meta) {
      const html = _ctxHtml();
      if (meta._contextMarkup !== html) {
        if (meta.firstElementChild && global.ChatTools && ChatTools.patchContent) {
          const next = meta.cloneNode(false); next.innerHTML = html;
          ChatTools.patchContent(meta, next);
        } else meta.innerHTML = html;
        meta._contextMarkup = html;
      }
      if (ctx._composerControls && ctx._composerControls.positionContext) ctx._composerControls.positionContext();
    }

  }

  function _uiHtml(req, st) {
    if (!req || st !== 'waiting-user') return '<div class="nask-ui"></div>';
    if (global.SoduWorkCreatorRegistry?.handles(req.method)) return '';
    if (req.method === 'permission' || req.method === 'askUserQuestion') return '';
    const title = ctx.esc(req.title || '需要你确认一下');
    const msg = ctx.esc(req.message || '');
    let btns = '';
    if (req.method === 'confirm') {
      btns = '<button class="nask-btn primary" data-ui-answer="confirm" data-ui-value="yes">好</button>' +
             '<button class="nask-btn" data-ui-answer="confirm" data-ui-value="no">不要</button>';
    } else if (req.method === 'select') {
      btns = (req.options || []).map((o, i) =>
        '<button class="nask-btn' + (i === 0 ? ' primary' : '') + '" data-ui-answer="select" data-ui-value="' +
        ctx.esc(o) + '">' + ctx.esc(o) + '</button>').join('');
    } else {
      btns = '<button class="nask-btn" data-ui-answer="cancel">跳过</button>';
    }
    return '<div class="nask-ui show"><b>' + title + '</b>' + (msg ? '<i>' + msg + '</i>' : '') +
      '<div class="nask-btns">' + btns + '</div></div>';
  }
    return { reset, _messageFooter, _historyMessageHtml, _historyReviewCards, _commandTimeline, _finalReplyIndexes, rich, _richPlain, CARET, _ensureHlCss, _inject, _blockHtml, _MCP_SAY, _friendlyTool, _toolHtml, _render, _ctxText, _tokenText, _ctxHtml, _uiHtml };
  }
  global.ChatMessageRenderer = { create, _growMessageWindow: growMessageWindow };
})(window);
