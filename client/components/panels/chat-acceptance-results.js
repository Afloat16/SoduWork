/* Acceptance results and approvals share the original conversation state without duplicating task facts. */
(function (global) {
  'use strict';
  let errorSequence = 0;
  function readableResult(text) {
    // Only presentation prose is normalized. Links, code and persisted evidence stay intact.
    return String(text || '').split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`|!?\[[^\]\n]*\]\([^\n]*?\)|https?:\/\/[^\s<>]+)/g)
      .map((part, index) => {
        if (index % 2) return part;
        return part.replace(/[（(]([^()（）\n]*)[）)]/g, (whole, content) => {
          const cleaned = content.replace(/(?:附件|文件|交付版本|审批单|会话|attachment|artifact version|approval|session)\s*ID\s*[:：]\s*[a-z0-9][a-z0-9_.:-]*(?:\s*[,，;；]\s*)?/gi, '')
            .replace(/^[\s,，;；]+|[\s,，;；]+$/g, '');
          return cleaned === content ? whole : cleaned ? '（' + cleaned + '）' : '';
        }).replace(/(^|\n)([ \t]*(?:[-*+]\s+|\d+[.)]\s+)?)criterion-(\d+)(?=\s*[:：])/gi,
          '$1$2验收标准 $3');
      }).join('');
  }
  function resultMarker(value) {
    return value.match(/(^|\n)[ \t]*(?:[-*+][ \t]+|\d+[.)][ \t]+|>[ \t]*)?(?:#{1,6}[ \t]*)?【(验收分析结果|验收退回卡|验收确认卡)】[ \t]*/);
  }
  function storageKey(id) {
    const scope = global.SoduWorkAPI?.taskStorageKey?.('ops');
    return id && scope && !scope.endsWith('@unbound') ? scope + ':review-history:' + encodeURIComponent(id) : '';
  }
  function forget(id) {
    const key = storageKey(id);
    try { if (key) global.localStorage?.removeItem(key); } catch (_) { /* Storage may be unavailable at logout. */ }
  }
  function validHistoryRow(card) {
    if (!card || typeof card.taskId !== 'string' || !card.taskId ||
        typeof card.id !== 'string' || !card.id) return false;
    const result = card.result;
    if (result == null) return true;
    if (typeof result !== 'object' || Array.isArray(result)) return false;
    if (!result.handoff) return typeof result.decision === 'string';
    return result.handoff === true && ['manual', 'auto'].includes(result.decision) &&
      typeof result.artifactVersionId === 'string' && Boolean(result.artifactVersionId) &&
      (result.acceptanceInstruction == null || typeof result.acceptanceInstruction === 'string') &&
      (result.acceptanceAttachmentIds == null || (Array.isArray(result.acceptanceAttachmentIds) &&
        result.acceptanceAttachmentIds.every(id => typeof id === 'string')));
  }
  function rememberHandoff(review) {
    const key = storageKey(review?.sessionId);
    if (!key || !review.taskId || !review.approvalId || !review.artifactVersionId) return false;
    try {
      let history = JSON.parse(global.localStorage?.getItem(key) || 'null');
      if (!Array.isArray(history?.rows)) history = { rows: [] };
      history.rows = history.rows.filter(validHistoryRow);
      const previous = history.rows.find(card => !card.inline && card.taskId === review.taskId && card.id === review.approvalId);
      if (previous?.result && !previous.result.handoff && ['approve', 'reject'].includes(previous.result.decision)) return false;
      const card = { ...previous, taskId: review.taskId, id: review.approvalId,
        result: { decision: review.mode === 'auto' ? 'auto' : 'manual', handoff: true,
          artifactVersionId: review.artifactVersionId,
          acceptanceInstruction: review.acceptanceInstruction || '',
          acceptanceAttachmentIds: (review.acceptanceAttachmentIds || []).slice(0, 60) } };
      if (!validHistoryRow(card)) return false;
      if (previous) history.rows[history.rows.indexOf(previous)] = card;
      else history.rows.push(card);
      global.localStorage?.setItem(key, JSON.stringify(history));
      if (global.CustomEvent) global.dispatchEvent?.(new global.CustomEvent('soduwork-acceptance-opened', { detail: { key } }));
      return true;
    } catch (_) { return false; /* A storage failure does not undo successful navigation. */ }
  }
  function create(ctx, { rich, invalidate }) {
    const acceptanceHandoffs = new Map();
    const acceptanceResultActions = new Set();
    const resultApprovals = new Map();
    // These receipts acknowledge successful UI operations, never replace Hub task facts.
    const approvalResults = new Map();
    const resultOutcomes = new Map();
    const pendingActions = new Set();
    const approvalAnchors = new Map();
    const approvalReviewers = new Map();
    const errorFields = new WeakMap();
    let epoch = 0;
    const acceptanceKey = (taskId, approvalId) => String(taskId || '') + ':' + String(approvalId || '');
    const hasReviewedTask = entry => Boolean(entry.task?.reviewedAt || entry.task?.reviewed_at);
    function previewReviewBlocked(entry) {
      if (!entry?.passive) return false;
      const task = global.ChatSendQueue?.receiptTask?.(entry) || entry.receipt?.task;
      return entry.receipt?.unavailable || task?.reviewedAt || task?.canReview === false ||
        task?.canViewExecution === false || task?.reviewRejected && task.requirementStage !== 'reviewing';
    }
    const isDecision = result => Boolean(result && !result.handoff);
    const currentReviewer = () => String(global.SoduWorkAPI?.clientAuthSnapshot?.()?.user?.id || global.__teamCap?.meId || '');
    const reviewerKey = (taskId, approvalId) => JSON.stringify([ctx._ref, ctx._sessionId,
      currentReviewer(), global.SoduWorkAPI?.taskStorageKey?.('acceptance-position') || '', taskId, approvalId]);
    let savedKey, savedCards;
    let reviewReads = new WeakMap();
    const historyKey = () => storageKey(ctx._sessionId);
    global.addEventListener?.('soduwork-acceptance-opened', event => {
      if (event.detail?.key !== historyKey()) return;
      savedKey = undefined;
      invalidate();
    });
    function saved() {
      const key = historyKey();
      if (key !== savedKey) {
        savedKey = key;
        try { savedCards = key && JSON.parse(global.localStorage?.getItem(key) || 'null'); }
        catch (_) { savedCards = null; }
        if (!savedCards || !Array.isArray(savedCards.rows)) savedCards = { rows: [] };
        savedCards.rows = savedCards.rows.filter(validHistoryRow);
      }
      return savedCards;
    }
    function saveHistory(history) {
      try { global.localStorage?.setItem(savedKey, JSON.stringify(history)); } catch (_) { /* Keep the card in this view. */ }
    }
    function prunePending(taskId, reviews = []) {
      const history = saved();
      const keep = new Map(reviews.map(review => [review.id, review.artifactVersionId]));
      const rows = history.rows.filter(card => {
        if (card.taskId !== taskId || card.inline) return true;
        // An opened draft is not a decision. Only its exact frozen version can be retried.
        if (card.result?.handoff) return keep.has(card.id) && keep.get(card.id) === card.result.artifactVersionId;
        return !card.pending || keep.has(card.id);
      });
      if (rows.length === history.rows.length) return;
      history.rows = rows;
      saveHistory(history);
    }
    function remember(card) {
      const history = saved();
      if (!savedKey) return;
      const index = history.rows.findIndex(row => row.id === card.id && row.taskId === card.taskId && row.inline === card.inline);
      if (index >= 0 && (card.pending && history.rows[index].result ||
          JSON.stringify(history.rows[index]) === JSON.stringify(card))) return;
      if (index < 0) history.rows.push(card);
      else history.rows[index] = card;
      saveHistory(history);
    }
    function rememberInline(taskId, approvalId, messageKey, outcome) {
      resultOutcomes.set(messageKey, outcome);
      const owner = Number(messageKey.split(':')[0]);
      const index = ctx._snap?.history?.messageIndices?.indexOf(owner) ?? owner;
      const source = ctx._snap?.messages?.[index];
      remember({ taskId, id: approvalId, inline: source?.taskOutputKey || messageKey, result: outcome });
    }
    function reset() {
      ctx._reviewReopen = null;
      epoch++; savedKey = undefined; reviewReads = new WeakMap();
      acceptanceHandoffs.clear(); acceptanceResultActions.clear(); resultApprovals.clear();
      approvalResults.clear(); resultOutcomes.clear(); pendingActions.clear();
      approvalAnchors.clear(); approvalReviewers.clear();
    }
    function outcomeLabel(outcome) {
      if (outcome.decision === 'analyze') return '已填入对话框，请按需选择插件后发送。';
      if (outcome.decision === 'auto') return '已打开自动验收会话';
      if (outcome.decision === 'manual') return '已转入会话分析';
      if (outcome.decision === 'reject') return '已退回修改';
      if (outcome.status === 'approved') return '已确认验收';
      return outcome.status === 'pending' ? '确认意见已提交，等待其他审批人' : '确认验收意见已提交';
    }
    function outcomeHtml(outcome) {
      return '<div class="nacceptance-result-outcome"><p class="nacceptance-result-followup">' + ctx.esc(outcomeLabel(outcome)) + '</p>' +
        (outcome.note ? '<p class="nacceptance-result-outcome-note" data-user-content>' + ctx.esc(outcome.note) + '</p>' : '') + '</div>';
    }
    function clearError(card) {
      const output = card.querySelector('[data-acceptance-result-error]');
      if (!output) return;
      const field = errorFields.get(output);
      if (field) {
        field.removeAttribute('aria-invalid');
        const descriptions = String(field.getAttribute('aria-describedby') || '').split(/\s+/)
          .filter(id => id && id !== output.id).join(' ');
        if (descriptions) field.setAttribute('aria-describedby', descriptions);
        else field.removeAttribute('aria-describedby');
      }
      output.remove();
    }
    function showError(card, text, field) {
      clearError(card);
      const output = document.createElement('p');
      output.className = 'nacceptance-result-error';
      output.dataset.acceptanceResultError = '';
      output.id = 'acceptance-result-error-' + ++errorSequence;
      output.setAttribute('role', 'alert');
      output.textContent = text;
      if (field) {
        errorFields.set(output, field);
        field.setAttribute('aria-invalid', 'true');
        field.setAttribute('aria-describedby', [field.getAttribute('aria-describedby'), output.id].filter(Boolean).join(' '));
        field.parentElement.append(output);
        field.focus();
      } else {
        const buttons = card.querySelector('.nacceptance-result-buttons');
        if (buttons) card.insertBefore(output, buttons);
        else card.append(output);
      }
    }
    function operationResults(entry) {
      const results = new Map();
      const me = currentReviewer().trim();
      for (const approval of entry.trace?.approvals || []) {
        // Task traces contain everyone's decisions. A global gate outcome is not a personal receipt.
        const mine = approval.myDecision || (me && approval.decisions?.find(row => String(row.userId || '') === me));
        const receipt = approvalResults.get(acceptanceKey(entry.taskId, approval.id));
        const decision = mine?.decision || (typeof mine === 'string' ? mine : '') ||
          (receipt && (({ approved: 'approve', rejected: 'reject' })[approval.status] || receipt.decision));
        if (approval.action === 'review' && ['approve', 'reject'].includes(decision)) {
          // A delayed pending trace cannot undo the final status returned by Hub.
          // The receipt is scoped to this exact request; new requests remain independent.
          const settledReceipt = ['approved', 'rejected'].includes(receipt?.status);
          const status = settledReceipt && (!approval.status || approval.status === 'pending')
            ? receipt.status : approval.status || receipt?.status;
          results.set(approval.id, { decision, status, note: mine?.note || receipt?.note || '',
            artifactVersionId: approval.artifactVersionId });
        }
      }
      for (const result of approvalResults.values()) {
        if (result.handoff && !savedHandoff(entry, entry.trace?.approvals?.find(row => row.id === result.approvalId) || {})) continue;
        if (result.taskId === entry.taskId && !results.has(result.approvalId)) results.set(result.approvalId, result);
      }
      for (const approval of entry.trace?.approvals || []) {
        const handoff = savedHandoff(entry, approval);
        if (handoff && !results.has(approval.id)) results.set(approval.id, handoff);
      }
      return results;
    }
    function savedHandoff(entry, approval) {
      if (hasReviewedTask(entry) || previewReviewBlocked(entry) || approval.action !== 'review' ||
          approval.status !== 'pending' || approval.myDecision || !approval.artifactVersionId) return null;
      return saved().rows.find(card => card.taskId === entry.taskId && card.id === approval.id && !card.inline &&
        card.result?.handoff === true && card.result.artifactVersionId === approval.artifactVersionId)?.result || null;
    }
    const interrupted = snapshot => ['failed', 'incomplete', 'unreachable', 'no-output', 'stopped', 'cancelled'].includes(snapshot?.status);
    function autoReviewVisible(taskId, id, result, messages, snapshot) {
      const version = result.artifactVersionId;
      // Only a native result for this delivery replaces the personal receipt.
      // A model quoting a marker or another review in the chat is insufficient.
      const matches = message => {
        if (message?.taskId !== taskId || !message.taskOutputKey || !Array.isArray(message.blocks)) return false;
        const prefix = 'acceptance-result:' + version + ':';
        const verdict = ['approve', 'reject'].find(value => message.taskOutputKey === prefix + value);
        return verdict && (result.handoff || result.decision === verdict) && completedReply(message) &&
          message.blocks.some(block => block.kind === 'text' && block.done !== false &&
            resultMarker(String(block.text || ''))?.[2] === (verdict === 'approve' ? '验收确认卡' : '验收退回卡'));
      };
      if (version && (messages.some(matches) || (snapshot !== ctx._snap && ctx._snap?.messages?.some(matches)))) return true;
      if (result.decision !== 'auto') return false;
      const opts = ctx._sessionOptions;
      if (opts?.taskRef && opts.taskRef !== taskId || opts?.approvalId && opts.approvalId !== id) return false;
      if (snapshot?.status === 'streaming' || snapshot?.execution?.running || ctx._sendState === 'sending') return true;
      if (interrupted(snapshot) && !ctx._conversationDraftText?.()) return false;
      return (opts?.acceptanceSession || opts?.acceptanceExecutionSession) && opts.acceptanceMode === 'auto' &&
        opts.taskRef === taskId && (opts.approvalId || 'direct:' + taskId) === id;
    }
    function operationHtml(entry, id, result, messages = ctx._snap?.messages || [], snapshot = ctx._snap) {
      if (autoReviewVisible(entry.taskId, id, result, messages, snapshot)) return '';
      if (result.handoff) {
        const review = entry.trace?.approvals?.find(row => row.id === id);
        const retry = savedHandoff(entry, review || {}) && entry.task?.canReview !== false;
        const failed = interrupted(snapshot);
        const reopen = retry ? '<div class="nacceptance-result-buttons"><button type="button" data-acceptance-reopen="' + ctx.esc(entry.taskId) +
          '" data-acceptance-reopen-version="' + ctx.esc(result.artifactVersionId) +
          '" data-acceptance-reopen-approval="' + ctx.esc(id) + '" data-acceptance-reopen-mode="' + ctx.esc(result.decision) +
          '">重新打开验收草稿</button></div>' : '';
        // Sidebar navigation can restore text without its acceptance send context.
        // Keep a way to rebind the draft without reviving the old status card.
        if (!failed && result.decision === 'auto') return reopen;
        return '<section class="nacceptance-result is-analysis" data-acceptance-operation="' + ctx.esc(id) + '" aria-label="验收会话">' +
          '<header><span class="nacceptance-result-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/></svg></span>' +
          '<span><b>验收会话</b><small data-user-content>' + ctx.esc(entry.task?.title || '') + '</small></span><em>待验收</em></header>' +
          '<div class="nacceptance-result-body">' + outcomeHtml(result) +
          '<p>' + (failed ? '本轮验收未完成，请重新打开草稿后重试。' : '验收结果尚未提交，可继续核验或重试。') + '</p>' +
          reopen + '</div></section>';
      }
      return '<section class="nacceptance-result ' + (result.decision === 'reject' ? 'is-rejected' : 'is-confirmed') +
        '" data-acceptance-operation="' + ctx.esc(id) + '" aria-label="操作结果">' +
        '<header><span class="nacceptance-result-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m5 12.5 4.2 4.2L19 7"/></svg></span>' +
        '<span><b>操作结果</b><small data-user-content>' + ctx.esc(entry.task?.title || '') + '</small></span><em>只读</em></header>' +
        '<div class="nacceptance-result-body">' + outcomeHtml(result) + '</div></section>';
    }
    function resultsHtml(entry) {
      return [...operationResults(entry)].map(([id, result]) => operationHtml(entry, id, result)).join('');
    }

    const timestamp = value => Number(value) || Date.parse(value || '') || 0;
    // Undefined permits legacy message matching; null means the available
    // version or attachment evidence rules out guessing a turn.
    function lockedDeliveryTurn(entry, approval) {
      const artifact = approval.confirmation?.lockedArtifact;
      if (!artifact) return undefined;
      const conflicts = (left, right) => left && right && left !== right;
      if (conflicts(artifact.id, approval.artifactVersionId) || conflicts(artifact.taskId, entry.taskId) ||
          conflicts(approval.taskId, entry.taskId)) return null;
      const ref = 'conversation:' + ctx._sessionId;
      if (artifact.sourceRef && artifact.sourceRef !== ref) return null;
      const primary = artifact.manifest?.primary;
      if (!Array.isArray(primary) || !primary.length) return undefined;
      // Frozen attachment IDs distinguish two versions of the same filename, even
      // when the Hub stored both approval timestamps at whole-second precision.
      const attachments = new Map((entry.trace.attachments || []).map(file => [file.id, file]));
      const identifiedVersion = Boolean(artifact.id && approval.artifactVersionId && artifact.taskId);
      let turnId, complete = identifiedVersion;
      for (const file of primary) {
        const attachment = attachments.get(file?.id), meta = attachment?.evidenceMeta;
        if (conflicts(file?.sourceRef, ref) || conflicts(attachment?.taskId, entry.taskId) ||
            conflicts(attachment?.sourceRef, ref) || conflicts(attachment?.role, 'output') ||
            conflicts(meta?.conversationId, ctx._sessionId) || conflicts(meta?.identifier, turnId)) return null;
        // An exact file reference missing from this page must wait for hydration.
        // Old Hub projections without provenance can still use their imported message keys.
        if (identifiedVersion && file?.id && file.sourceRef === ref && !attachment) return null;
        if (!file?.id || !file.sourceRef || !attachment?.taskId || !attachment.sourceRef ||
            !attachment.role || !meta?.conversationId || !meta.identifier) complete = false;
        if (meta?.identifier) turnId = meta.identifier;
      }
      return complete ? turnId : undefined;
    }
    function nativeReviewTurn(entry, at, messages, lockedTurn) {
      if (lockedTurn === null || !ctx._sessionId || !at && !lockedTurn) return null;
      const turns = new Map();
      for (const event of entry.trace.timeline || []) {
        const detail = event.detail || {}, time = timestamp(event.at);
        if (event.kind !== 'conversation.turn' || !time || !detail.turnId || !detail.conversationId) continue;
        const key = JSON.stringify([detail.conversationId, detail.turnId]);
        const turn = turns.get(key) || { ...detail, at: time, failed: false };
        turn.at = Math.min(turn.at, time);
        turn.failed ||= ['failed', 'cancelled', 'canceled'].includes(detail.state);
        turns.set(key, turn);
      }
      // Compare Hub timestamps only. A late state update cannot make an older
      // turn own a newer gate; equal starts for distinct turns are ambiguous.
      let turn;
      if (lockedTurn) turn = turns.get(JSON.stringify([ctx._sessionId, lockedTurn]));
      else {
        const candidates = [...turns.values()].filter(turn => turn.at <= at).sort((a, b) => b.at - a.at);
        if (candidates[0]?.at === candidates[1]?.at) return null;
        turn = candidates[0];
      }
      if (!turn || turn.failed || turn.executor !== 'native' ||
          turn.conversationId !== ctx._sessionId) return null;
      const users = messages.flatMap((message, index) => message.role === 'user' &&
        message.submissionId === turn.turnId ? [index] : []);
      if (users.length !== 1) return null;
      const from = users[0];
      const next = messages.findIndex((message, index) => index > from && message.role === 'user');
      return { from, until: next < 0 ? messages.length : next };
    }
    function completedReply(message) {
      if (message?.role !== 'assistant' || message.done === false || message.errorMessage ||
          /^(tool_?use|tool_?calls?|error|aborted|cancelled|canceled|length|max_tokens)$/i.test(message.stopReason || '')) return false;
      const last = (message.blocks || []).findLast(block => block.kind === 'toolcall' || String(block.text || '').trim());
      return last?.kind === 'text' && last.done !== false;
    }

    function analysisReceipt(message) {
      const prefix = 'acceptance-analysis:v1:';
      if (message?.role !== 'assistant' || message.done === false ||
          !String(message.taskOutputKey || '').startsWith(prefix)) return null;
      try {
        const value = JSON.parse(decodeURIComponent(message.taskOutputKey.slice(prefix.length)));
        if (!value || typeof value !== 'object' || !value.taskId || !value.approvalId ||
            !value.artifactVersionId || !/^[a-zA-Z0-9_-]{1,64}$/.test(value.turnId || '') ||
            String(message.taskId || '') !== value.taskId) return null;
        return value;
      } catch (_) { return null; }
    }

    function supersededText(index, blockIndex, snapshot = ctx._snap) {
      const messages = snapshot?.messages || [], message = messages[index];
      const next = messages[index + 1], receipt = analysisReceipt(next);
      if (!receipt || !completedReply(message)) return false;
      const user = messages.slice(0, index).findLast(row => row.role === 'user');
      const blocks = message.blocks || [], lastTool = blocks.findLastIndex(block => block.kind === 'toolcall');
      const text = blocks.slice(lastTool + 1).filter(block => block.kind === 'text')
        .map(block => String(block.text || '')).join('\n\n').trim();
      const saved = (next.blocks || []).filter(block => block.kind === 'text')
        .map(block => String(block.text || '')).join('\n\n').trim();
      // The original provider output stays in the archive. Only its exact,
      // same-turn native result replaces the repeated text on screen.
      return (user?.submissionId || snapshot?.history?.leadingUserSubmissionId) === receipt.turnId && blockIndex > lastTool && text === saved;
    }

    function reviewPlaceholder(taskId, failed) {
      return '<section class="tfd-inline-approval nreview-placeholder" role="status"><header><b>验收交付结果</b></header>' +
        (failed ? '<p>证据暂时不可用</p><button type="button" data-review-retry="' +
          ctx.esc(taskId) + '">重新加载</button>' : '<p>正在核对审批权限与证据…</p>') + '</section>';
    }

    function timeline(entries, messages = [], start = 0, snapshot = ctx._snap, historicalPage = false) {
      const owner = index => snapshot?.history?.messageIndices?.[index] ??
        ((Number(snapshot?.history?.messageStart) || 0) + index);
      const positions = [];
      for (const entry of entries) {
        if (entry.executionElsewhere || !global.TaskTraceApproval) continue;
        if (!entry.trace || historicalPage) {
          const canRefresh = !historicalPage && (snapshot?.execution?.requirementPreview || entry.passive && !snapshot?.localReplica);
          for (const card of saved().rows) {
            if (card.taskId !== entry.taskId || card.inline) continue;
            const settled = isDecision(card.result);
            if (!settled && (!canRefresh || hasReviewedTask(entry) || previewReviewBlocked(entry) ||
                !(card.pending || card.result?.handoff))) continue;
            const index = card.messageKey ? messages.findIndex(message => message.taskOutputKey === card.messageKey) :
              messages.findIndex((message, i) => owner(i) === card.after);
            if (index < start - 1 || index < 0 && !(card.after === -1 && owner(0) === 0)) continue;
            const key = JSON.stringify([entry.taskId, card.id]);
            if (!settled && card.result && autoReviewVisible(entry.taskId, card.id, card.result, messages, snapshot)) continue;
            const body = settled ? operationHtml(entry, card.id, card.result, messages, snapshot) :
              reviewPlaceholder(entry.taskId, reviewReads.get(entry) === 'failed');
            if (!body) continue;
            positions.push({ index: index + 1, key, taskId: entry.taskId, at: card.at, order: positions.length,
              html: '<div class="nchat-task-confirmation" data-chat-node="task-confirmation:approval:' +
                ctx.esc(key) + '">' + body + '</div>' });
          }
          if (canRefresh) restoreReview(entry, messages);
          continue;
        }
        const pending = new Map((entry.historyResultsOnly ? [] : pendingApprovals(entry)).map(row => [row.id, row]));
        const results = operationResults(entry);
        const ids = new Set([...pending.keys(), ...results.keys()]);
        const taskId = String(entry.taskId || '');
        const outputIndices = taskId ? messages.reduce((indices, message, messageIndex) => {
          if (message?.role === 'assistant' && String(message.taskId || '') === taskId &&
              message.taskOutputKey && message.done !== false &&
              (!Array.isArray(message.blocks) || message.blocks.some(block => block?.kind === 'text' && block.done !== false))) indices.push(messageIndex);
          return indices;
        }, []) : [];
        for (const id of ids) {
          const key = JSON.stringify([entry.taskId, id]);
          const approval = entry.trace.approvals?.find(row => row.id === id);
          const me = currentReviewer().trim();
          const direct = String(id || '').startsWith('direct:');
          // Pool reviews need an explicit assignment (or reviewer field) from
          // the server. Only direct reviews may fall back to the creator; a
          // namesake pool task must not gain a self-review position by guesswork.
          const ownDecision = approval?.decisions?.some(row => String(row.userId || '') === me &&
            ['approve', 'reject'].includes(row.decision));
          const reviewer = String(approval?.assignment?.userId || approvalReviewers.get(reviewerKey(taskId, id)) ||
            (ownDecision ? me : '') || entry.task?.reviewerUserId ||
            (direct ? entry.task?.createdBy : '') || '').trim();
          const executor = String(entry.task?.assigneeUserId || entry.task?.executorUserId ||
            entry.task?.executionContext?.assigneeUserId || (direct ? entry.task?.createdBy : '') || '').trim();
          const samePerson = Boolean(me && reviewer && executor && me === reviewer && me === executor);
          const approvalAt = timestamp(approval?.createdAt) || timestamp(approval?.gate?.createdAt);
          const selfReview = samePerson && approval?.action === 'review';
          const lockedTurn = selfReview && ctx._sessionId ? lockedDeliveryTurn(entry, approval) : undefined;
          const native = selfReview ? nativeReviewTurn(entry, approvalAt, messages, lockedTurn) : null;
          let anchor = approvalAnchors.get(key);
          if (!anchor) {
            // Approval creation is immutable; resolution and task updates must not move its slot.
            const at = approvalAt || timestamp(approval?.myDecision?.at) || timestamp(approval?.resolvedAt);
            let index = at ? messages.findIndex(message => timestamp(message.sentAt || message.completedAt) > at) : -1;
            if (index < 0) index = messages.length;
            // A partially loaded archive cannot locate a preceding card until older history arrives.
            if (index === 0 && owner(0) > 0 && !native) continue;
            anchor = { after: index ? owner(index - 1) : -1, at, order: approvalAnchors.size,
              messageKey: index ? String(messages[index - 1]?.taskOutputKey || '') : '' };
            if (messages.length || !at) approvalAnchors.set(key, anchor);
          }
          const matched = anchor.messageKey ? messages.findIndex(message => message.taskOutputKey === anchor.messageKey) : -1;
          let index = matched >= 0 ? matched + 1 : messages.findIndex((_, at) => owner(at) > anchor.after);
          if (index < 0) index = messages.length;
          if (selfReview) {
            let outputIndex = -1;
            if (native) {
              const last = messages[native.until - 1];
              // Only a still-generating matching turn defers controls. A human
              // gate, failed turn or later chat must leave its review reachable.
              const runningTool = (ctx._snap?.tools || []).some(tool => tool.state === 'running' &&
                Number(tool.after) >= native.from && Number(tool.after) < native.until);
              if (pending.has(id) && ctx._snap?.status === 'streaming' && !ctx._snap.pendingUi &&
                  !ctx._snap.execution?.limitRequest && native.until === messages.length &&
                  (last?.role === 'assistant' && last.done === false || runningTool)) continue;
              const candidate = messages.findLastIndex((message, at) => at > native.from && at < native.until &&
                message.role === 'assistant' && (message.blocks || []).some(block =>
                  block.kind === 'toolcall' || String(block.text || '').trim()));
              const output = messages[candidate];
              if (completedReply(output) && (!output.taskId || String(output.taskId) === taskId)) outputIndex = candidate;
            } else if (lockedTurn === undefined && outputIndices.length) {
              // Imported task streams already carry their source identity.
              // Restrict correction to this user turn so an older output cannot
              // pin a rework review above its own answer or move it to a later turn.
              const from = messages.findLastIndex((message, at) => at < index && message.role === 'user');
              const next = messages.findIndex((message, at) => at > from && message.role === 'user');
              const until = next < 0 ? messages.length : next;
              outputIndex = outputIndices.findLast(at => at > from && at < until) ?? -1;
            }
            if (outputIndex >= 0 && (native || outputIndex >= index)) {
              anchor = { ...anchor, after: owner(outputIndex), messageKey: String(messages[outputIndex]?.taskOutputKey || '') };
              approvalAnchors.set(key, anchor);
              index = outputIndex + 1;
            }
          }
          if (index < start || (matched < 0 && index === 0 && owner(0) > anchor.after + 1)) continue;
          const body = results.has(id) ? operationHtml(entry, id, results.get(id), messages, snapshot) : global.TaskTraceApproval.html(entry.trace.approvals, {
            variant: 'task', taskId: entry.taskId, taskTitle: entry.task?.title,
            blocksExecution: pending.get(id)?.action !== 'review' || ctx._collabEntryStatus(entry) !== 'completed',
          }, id);
          if (results.has(id)) {
            remember({ taskId, id, after: anchor.after, messageKey: anchor.messageKey, at: anchor.at,
              result: { ...results.get(id) } });
          }
          if (body && selfReview && pending.has(id) && !results.has(id))
            remember({ taskId, id, after: anchor.after, messageKey: anchor.messageKey, at: anchor.at, pending: true });
          if (body) positions.push({ index, key, taskId: entry.taskId, at: anchor.at, order: anchor.order,
            html: '<div class="nchat-task-confirmation" data-chat-node="task-confirmation:approval:' +
            ctx.esc(key) + '" data-task-confirmation="' + ctx.esc(entry.taskId) + '">' + body +
            (entry.verifiedPreviewReview && pending.has(id) && !results.has(id) &&
              saved().rows.some(card => card.taskId === taskId && card.id === id && card.pending)
              ? reviewPlaceholder(taskId, false) : '') + '</div>' });
        }
      }
      return positions.sort((left, right) => left.index - right.index ||
        (left.at && right.at ? left.at - right.at : 0) || left.order - right.order);
    }

    // Reopen a bound conversation independently of file deliveries or a later task event.
    // A saved pending position can paint immediately. Only a fresh Hub trace restores actions.
    function restoreReview(entry, messages) {
      const scope = historyKey(), taskId = entry.taskId;
      const api = global.SoduWorkAPI;
      if (!scope || !api?.taskTrace || !messages.length || reviewReads.has(entry)) return;
      // The Hub can open another review without changing the local transcript revision.
      const generation = epoch, view = ctx._viewEpoch, loadSeq = entry.loadSeq;
      const current = () => generation === epoch && view === ctx._viewEpoch && scope === historyKey() &&
        ctx._collabTasks?.get(taskId) === entry && loadSeq === entry.loadSeq && !entry.trace;
      reviewReads.set(entry, 'loading');
      Promise.resolve().then(() => current() && api.taskTrace(taskId)).then(reply => {
        if (!current()) return;
        if (reply?.ok === false || Number(reply?.statusCode || reply?.status) >= 400) throw reply;
        const trace = reply?.trace || reply;
        if (trace?.task?.id !== taskId || !Array.isArray(trace.approvals)) throw Error('Invalid task trace');
        // The preview also needs the completed task's brief, verdict and timing.
        // Keep them out of the live approval/execution model. A direct detail
        // read may already have returned while this cached trace was in flight.
        if (entry.passive && !ctx._snap?.sharedOnDevice && !entry.receipt?.unavailable) {
          const receipt = entry.receipt || { task: trace.task, fromTrace: true };
          entry.receipt = { ...receipt, execution: trace.execution };
        }
        const approvals = trace.approvals.filter(review => {
          const origin = review.confirmation?.lockedArtifact?.sourceRef;
          if (origin?.startsWith('conversation:')) return origin === 'conversation:' + ctx._sessionId;
          const executionId = trace.task.workRouting?.conversationTurn?.conversationId;
          return review.status !== 'pending' || !executionId || executionId === ctx._sessionId;
        });
        const record = { ...entry, task: trace.task, trace: { ...trace, approvals }, historyResultsOnly: true };
        const results = operationResults(record);
        if (results.size) timeline([record], ctx._snap?.messages || [], 0);
        // An outstanding review still has a live card after the execution turn
        // ends. Use the current account's business response for its controls.
        const reviewable = !hasReviewedTask(trace) && !hasReviewedTask(entry) &&
          !previewReviewBlocked(entry) && trace.task.canReview !== false;
        const pending = reviewable ? approvals.filter(review => review.action === 'review' && review.status === 'pending' &&
          !review.myDecision && !isDecision(results.get(review.id))) : [];
        prunePending(taskId, pending);
        if (pending.length) {
          entry.task = { ...entry.task, ...trace.task };
          entry.trace = { ...trace, approvals: approvals.filter(row => row.action === 'review') };
          entry.verifiedPreviewReview = true;
        }
        reviewReads.set(entry, 'ready');
        invalidate();
      }).catch(error => {
        if (!current()) return;
        const status = error?.statusCode || error?.response?.status || error?.status;
        if ([403, 404, 410].includes(Number(status))) prunePending(taskId);
        reviewReads.set(entry, 'failed');
        invalidate();
      });
    }

    function _acceptanceResultHtml(text, resultKey, sourceIndex, snapshot = ctx._snap, historicalPage = false) {
      const value = String(text || '').trim();
      const messages = snapshot?.messages || [];
      const messageIndex = sourceIndex ?? Number(String(resultKey).split(':')[0]);
      const receipt = analysisReceipt(messages[messageIndex]);
      const source = messages[messageIndex];
      if (source?.role === 'assistant' && (source.done === false || source.errorMessage ||
          /^(tool_?use|tool_?calls?|error|aborted|cancelled|canceled|length|max_tokens)$/i.test(source.stopReason || ''))) return '';
      // Models occasionally add a short preface or Markdown heading before the
      // protocol marker. Keep the whole reply in the result card instead of
      // falling back to plain Markdown with no decision controls.
      const marker = resultMarker(value);
      if (!marker && !receipt) return '';
      const kind = receipt ? '验收分析结果' : marker[2];
      const analysis = kind === '验收分析结果';
      const rejected = kind === '验收退回卡';
      const body = marker ? (value.slice(0, marker.index) + value.slice(marker.index + marker[0].length)).trim() : value;
      const title = analysis ? '验收分析结果' : '自动验收审核结果';
      const state = analysis ? 'is-analysis' : (rejected ? 'is-rejected' : 'is-confirmed');
      const icon = rejected
        ? '<path d="m7 7 10 10M17 7 7 17"/>'
        : '<path d="m5 12.5 4.2 4.2L19 7"/>';
      const subtitle = analysis
        ? '分析已完成，请根据逐项依据在验收卡中确认或退回'
        : '自动验收会话已完成，结果与逐项依据已留在当前会话';
      const status = analysis ? '待人工确认' : (rejected ? '需要修改' : '已确认');
      const taskId = String(receipt?.taskId || ctx._sessionOptions?.taskRef || ctx._sessionOptions?.taskId ||
        ctx._activeCollabTaskId || ctx._collaborationTaskId || ctx._collaborationTask?.id || '').trim();
      const taskEntry = taskId && ctx._collabTasks?.get?.(taskId);
      const approvals = taskEntry?.trace?.approvals || ctx._collaborationTrace?.approvals || [];
      const review = Array.isArray(approvals)
        ? receipt ? approvals.find(item => item && item.action === 'review' && item.id === receipt.approvalId) :
          approvals.find(item => item && item.action === 'review' && item.status === 'pending' && !item.myDecision) ||
          approvals.find(item => item && item.action === 'review')
        : null;
      const approvalId = String(receipt?.approvalId || ctx._sessionOptions?.approvalId || review?.id || '').trim() || (taskId ? 'direct:' + taskId : '');
      const actionKey = taskId + ':' + approvalId + ':analysis:' + String(resultKey || 'latest');
      const inline = source?.taskOutputKey || resultKey;
      const outcome = resultOutcomes.get(resultKey) || saved().rows.find(card =>
        card.inline === inline && card.taskId === taskId && card.id === approvalId)?.result;
      const latestUser = messages.findLastIndex(message => message?.role === 'user');
      const task = taskEntry?.task || ctx._collaborationTask || {};
      const trace = taskEntry?.trace || ctx._collaborationTrace || {};
      const artifactId = review?.artifactVersionId || (!review && trace.artifacts?.at(-1)?.id) || '';
      const boundReview = !receipt || (String(task.id || taskId) === receipt.taskId &&
        (review || receipt.approvalId === 'direct:' + receipt.taskId) &&
        receipt.artifactVersionId === artifactId &&
        (!task.requirementVersion || Number(task.requirementVersion) === Number(receipt.requirementVersion)) &&
        messages[latestUser]?.submissionId === receipt.turnId);
      const subject = approvalId + ':' + String(receipt?.artifactVersionId || review?.artifactVersionId || '');
      if ((review || task.status === 'done') && !resultApprovals.has(resultKey)) resultApprovals.set(resultKey, subject);
      const messageAt = Number(messages[messageIndex]?.sentAt || messages[messageIndex]?.completedAt || 0);
      const reviewAt = Number(review?.createdAt || 0);
      // Historical analysis must never acquire a later round's approval controls.
      const verified = !snapshot?.execution?.requirementPreview || (taskEntry?.verifiedPreviewReview && review?.status === 'pending');
      const actionable = !historicalPage && verified && !previewReviewBlocked(taskEntry) &&
        analysis && boundReview && taskId && !task.reviewedAt && task.canReview !== false &&
        (review ? review.status === 'pending' && !review.myDecision && approvalId === review.id : task.status === 'done') &&
        !(messageAt && reviewAt && messageAt < reviewAt) &&
        resultApprovals.get(resultKey) === subject && Number.isInteger(messageIndex) && messageIndex > latestUser &&
        !outcome && !acceptanceResultActions.has(actionKey) &&
        !['approve', 'reject'].includes(acceptanceHandoffs.get(acceptanceKey(taskId, approvalId)));
      const actions = actionable
        ? '<div class="nacceptance-result-actions" data-acceptance-message-key="' + ctx.esc(resultKey) + '" data-acceptance-result-key="' + ctx.esc(actionKey) + '" data-acceptance-result-task="' + ctx.esc(taskId) + '" data-acceptance-result-approval="' + ctx.esc(approvalId) + '">' +
          '<label class="nacceptance-result-note"><span>验收意见 <small>退回时必填</small></span><textarea rows="2" maxlength="2000" data-acceptance-result-note placeholder="确认结果，或写明需要修改的内容"></textarea></label>' +
          '<label class="nacceptance-result-files"><input type="file" multiple data-acceptance-result-file hidden><span>添加返修资料（可选）</span><small data-acceptance-result-file-list></small></label>' +
          '<label class="nacceptance-result-analysis"><span>补充分析项 <small>可选</small></span><textarea rows="2" maxlength="2000" data-acceptance-result-analysis placeholder="还需要核对什么？填写后可继续分析"></textarea></label>' +
          '<div class="nacceptance-result-buttons"><button type="button" data-acceptance-result-action="analyze">继续分析</button><button type="button" data-acceptance-result-action="reject">退回修改</button><button type="button" class="primary" data-acceptance-result-action="approve">确认验收</button></div></div>'
        : '';
      return '<section class="nacceptance-result ' + state + '" aria-label="' + title + '">' +
        '<header><span class="nacceptance-result-icon" aria-hidden="true"><svg viewBox="0 0 24 24">' + icon + '</svg></span>' +
        '<span><b>' + title + '</b><small>' + (actionable ? subtitle : '结果已保留，仅供查阅') + '</small></span>' +
        '<em>' + (outcome ? '操作结果' : !actionable && analysis ? '历史记录' : status) + '</em></header>' +
        '<div class="nacceptance-result-body">' + rich(readableResult(body)) +
        (outcome ? outcomeHtml(outcome) : actions) + '</div></section>';
    }

    async function _acceptanceResultAction(button) {
      const card = button?.closest?.('[data-acceptance-result-key]');
      if (!card || button.disabled) return;
      const taskId = String(card.getAttribute('data-acceptance-result-task') || '').trim();
      const approvalId = String(card.getAttribute('data-acceptance-result-approval') || '').trim();
      const key = String(card.getAttribute('data-acceptance-result-key') || '');
      const messageKey = String(card.getAttribute('data-acceptance-message-key') || '');
      if (acceptanceResultActions.has(key) || pendingActions.has(key)) return;
      const currentEpoch = epoch, initialScope = historyKey();
      const decision = button.getAttribute('data-acceptance-result-action');
      if (!['analyze', 'approve', 'reject'].includes(decision)) return;
      clearError(card);
      if (decision === 'analyze') {
        const analysisInput = card.querySelector('[data-acceptance-result-analysis]');
        const prompt = String(analysisInput?.value || '').trim();
        if (!prompt) {
          showError(card, '请填写需要补充核对的内容，再继续分析。', analysisInput);
          return;
        }
        const composer = ctx._mount()?.querySelector?.('#nchatInput');
        if (!composer) {
          showError(card, '当前对话输入框不可用，请刷新后重试。');
          return;
        }
        const followUp = '请补充验收分析：\n' + prompt;
        composer.value = [String(composer.value || '').trim(), followUp].filter(Boolean).join('\n\n');
        composer.dispatchEvent(new Event('input', { bubbles: true }));
        composer.focus();
        acceptanceResultActions.add(key);
        rememberInline(taskId, approvalId, messageKey, { decision });
        const notice = document.createElement('p');
        notice.className = 'nacceptance-result-followup';
        notice.textContent = '已填入对话框，请按需选择插件后发送。';
        card.replaceChildren(notice);
        invalidate();
        return;
      }
      const note = String(card.querySelector('[data-acceptance-result-note]')?.value || '').trim();
      if (decision === 'reject' && !note) {
        const input = card.querySelector('[data-acceptance-result-note]');
        showError(card, '请写明需要修改的内容，再退回。', input);
        return;
      }
      const files = [...(card.querySelector('[data-acceptance-result-file]')?.files || [])];
      if (files.length > 20) return;
      pendingActions.add(key);
      card.setAttribute('aria-busy', 'true');
      card.querySelectorAll('button,input,textarea').forEach(node => { node.disabled = true; });
      try {
        const api = global.SoduWorkAPI;
        const attachmentIds = [];
        if (decision === 'reject' && files.length) {
          const direct = approvalId.startsWith('direct:');
          const upload = direct ? api?.uploadTaskReworkMaterial : api?.uploadApprovalReworkMaterial;
          if (!upload || (direct ? !taskId : !approvalId)) throw Error('当前客户端暂不支持上传返修资料，请刷新后重试');
          for (const file of files) {
            const result = await upload(direct ? taskId : approvalId, file);
            const row = result?.attachment || result?.item || result;
            const id = String(row?.id || row?.attachmentId || '').trim();
            if (!id) throw Error('返修资料上传后没有返回附件标识');
            attachmentIds.push(id);
          }
        }
        let result;
        if (approvalId.startsWith('direct:')) {
          result = decision === 'approve' ? await api.reviewTask(taskId, note) :
            await api.rejectArtifact(taskId, note, true, attachmentIds);
        } else {
          result = await api.decideApproval(approvalId, decision, note, undefined, attachmentIds);
        }
        if (!result || result.ok === false) throw Error('验收意见没有提交成功，请刷新后重试');
        if (currentEpoch !== epoch || initialScope !== historyKey()) return;
        acceptanceResultActions.add(key);
        const outcome = { decision, note, status: result.request?.status || '' };
        rememberInline(taskId, approvalId, messageKey, outcome);
        acceptanceHandoffs.set(acceptanceKey(taskId, approvalId), decision);
        const notice = document.createElement('p');
        notice.className = 'nacceptance-result-followup';
        notice.textContent = outcomeLabel(outcome);
        card.replaceChildren(notice);
        /*
         * Same-person acceptance temporarily reuses the execution session. Clear its acceptance
         * marker after submitting the decision so ordinary follow-up and rework can continue;
         * preserve dedicated acceptance-session metadata.
         */
        if (ctx._sessionOptions?.acceptanceExecutionSession === true) {
          ctx._sessionOptions = { ...ctx._sessionOptions, acceptanceExecutionSession: false,
            acceptanceSession: false, acceptanceMode: 'manual', approvalId: '', acceptanceAttachmentIds: [] };
        }
        invalidate();
        // A failed refresh cannot turn an accepted decision into a retryable form.
        try { await ctx._loadCollabTask?.(taskId); } catch (_) { /* Hub accepted the decision. */ }
        if (currentEpoch === epoch && initialScope === historyKey()) {
          if (decision === 'reject') ctx._offerReworkDraft?.(taskId,
            result.request?.id || (approvalId.startsWith('direct:') ? result.task?.workRouting?.reworkPending?.requestId : approvalId));
          invalidate();
        }
      } catch (error) {
        if (currentEpoch !== epoch || acceptanceResultActions.has(key)) return;
        card.removeAttribute('aria-busy');
        card.querySelectorAll('button,input,textarea').forEach(node => { node.disabled = false; });
        showError(card, String(error?.message || '验收意见没有提交成功，请刷新后重试'));
      } finally {
        if (currentEpoch === epoch) pendingActions.delete(key);
      }
    }

    function pendingApprovals(entry) {
      // A cloud conversation is already executing on the assigned runner.
      // Its task trace may contain workflow approvals used by the generic
      // task surface, but surfacing those as an actionable card here is
      // misleading and blocks the ordinary cloud result presentation.
      // Cloud handles can be represented by the active snapshot, the
      // controller snapshot, or the execution projection while a passive
      // view is being resumed. Treat all of those shapes as the same cloud
      // conversation so a stale task trace cannot reintroduce an approval
      // card during the short reopen window.
      const cloudConversation = ctx._snap?.cloudHandoff?.phase === 'committed' ||
        ctx._snap?.snapshot?.cloudHandoff?.phase === 'committed' ||
        ctx._snap?.execution?.cloud === true || ctx._snap?.execution?.mode === 'cloud';
      const acceptanceConversation = ctx._sessionOptions?.acceptanceSession === true ||
        ctx._sessionOptions?.acceptanceExecutionSession === true;
      const activeTaskId = String(ctx._sessionOptions?.taskRef || ctx._activeCollabTaskId ||
        ctx._collaborationTaskId || '').trim();
      const messages = Array.isArray(ctx._snap?.messages) ? ctx._snap.messages : [];
      const latestUser = messages.findLastIndex?.(message => message?.role === 'user') ??
        messages.reduce((last, message, index) => message?.role === 'user' ? index : last, -1);
      const replies = latestUser >= 0 && activeTaskId && activeTaskId === String(entry.taskId || '').trim()
        ? messages.slice(latestUser + 1).filter(message => message.role === 'assistant') : [];
      const receipts = replies.map(analysisReceipt).filter(Boolean);
      const legacyAnalysis = !receipts.length && replies.findLast(message =>
        message.blocks?.some(block => block.kind === 'text' && /【验收分析结果】/.test(block.text || '')));
      const coveredByAnalysis = approval => {
        if (approval.action !== 'review') return false;
        if (receipts.length) return receipts.some(receipt => receipt.taskId === activeTaskId &&
          receipt.approvalId === approval.id && receipt.artifactVersionId === approval.artifactVersionId);
        if (!legacyAnalysis) return false;
        const at = timestamp(legacyAnalysis.sentAt || legacyAnalysis.completedAt);
        return !at || at >= timestamp(approval.createdAt);
      };
      /*
       * task.updated may arrive before taskTrace after acceptance elsewhere. reviewedAt is
       * authoritative completion evidence; stale approval snapshots must not restore a
       * pending-review card.
       */
      const taskReviewed = hasReviewedTask(entry);
      const activeReview = approval => {
        const currentApproval = ctx._sessionOptions?.approvalId || (activeTaskId ? 'direct:' + activeTaskId : '');
        if (!acceptanceConversation || activeTaskId && activeTaskId !== entry.taskId ||
            currentApproval && currentApproval !== approval.id) return false;
        const prior = saved().rows.find(card => !card.inline && card.taskId === entry.taskId && card.id === approval.id && card.result?.handoff);
        return !prior || prior.result.artifactVersionId === approval.artifactVersionId;
      };
      const handedOff = approval => {
        const key = acceptanceKey(entry.taskId, approval.id), receipt = approvalResults.get(key);
        return acceptanceHandoffs.has(key) && (!receipt?.handoff || Boolean(savedHandoff(entry, approval)));
      };
      return cloudConversation || taskReviewed ? [] : (entry.trace.approvals || []).filter(a =>
        a.status === 'pending' && !(a.action === 'review' && previewReviewBlocked(entry)) &&
        !a.myDecision && !activeReview(a) && !savedHandoff(entry, a) && !coveredByAnalysis(a) && !handedOff(a));
    }

    function bind(list) {
      if (list && list.dataset && !list.dataset.acceptanceResultBound) {
        list.dataset.acceptanceResultBound = '1';
        list.addEventListener('click', event => {
          const reopen = event.target.closest?.('[data-acceptance-reopen]');
          if (reopen?.hasAttribute?.('data-acceptance-reopen') && !reopen.disabled) {
            event.preventDefault();
            const entry = ctx._collabTasks?.get(reopen.dataset.acceptanceReopen);
            const review = entry?.trace?.approvals?.find(row => row.id === reopen.dataset.acceptanceReopenApproval);
            const handoff = review && savedHandoff(entry, review);
            if (handoff && entry.task?.canReview !== false &&
                reopen.dataset.acceptanceReopenVersion === handoff.artifactVersionId) {
              const generation = epoch, scope = historyKey(), view = ctx._viewEpoch;
              const isCurrent = () => {
                // History hydration may replace the entry while retaining the same pending review.
                const live = ctx._collabTasks?.get(entry.taskId);
                return generation === epoch && scope === historyKey() && view === ctx._viewEpoch &&
                  live?.task?.canReview !== false && live?.trace?.approvals?.some(row =>
                    row.id === review.id && savedHandoff(live, row)?.artifactVersionId === handoff.artifactVersionId);
              };
              reopen.disabled = true;
              const pending = Promise.resolve(global.TaskTraceApproval?.openAcceptance(entry.task || {id:entry.taskId}, {
                approvalId: reopen.dataset.acceptanceReopenApproval, acceptanceMode: handoff.decision, reopenDraft: true,
                acceptanceInstruction: handoff.acceptanceInstruction || '',
                acceptanceAttachmentIds: (handoff.acceptanceAttachmentIds || []).slice(),
                isCurrent, expectedArtifactVersionId: handoff.artifactVersionId,
              })).catch(error => { if (isCurrent()) global.petSay?.(String(error?.message || error)); })
                .finally(() => {
                  if (ctx._reviewReopen === pending) ctx._reviewReopen = null;
                  if (reopen.isConnected) reopen.disabled = false;
                });
              if (handoff.decision === 'auto') ctx._reviewReopen = pending;
            }
            return;
          }
          const retry = event.target.closest?.('[data-review-retry]');
          const entry = retry && ctx._collabTasks?.get(retry.dataset.reviewRetry);
          if (entry && reviewReads.get(entry) === 'failed') {
            reviewReads.delete(entry);
            invalidate();
          }
          const button = event.target.closest?.('[data-acceptance-result-action]');
          if (button) { event.preventDefault(); void _acceptanceResultAction(button); }
        });
        list.addEventListener('input', event => {
          const card = event.target.closest?.('[data-acceptance-result-key]');
          const output = card?.querySelector('[data-acceptance-result-error]');
          if (output && (!errorFields.has(output) || errorFields.get(output) === event.target)) clearError(card);
        });
    }
    }

    function bindApproval(root, id, entry) {
      let rejectedId = '';
      const boundEpoch = epoch, boundMe = currentReviewer();
      const boundRef = ctx._ref, boundSession = ctx._sessionId;
      const scope = () => global.SoduWorkAPI?.taskStorageKey?.('acceptance-position') || '';
      const boundScope = scope();
      const sameView = () => boundEpoch === epoch && boundMe === currentReviewer() &&
        boundRef === ctx._ref && boundSession === ctx._sessionId && boundScope === scope();
      const current = () => boundMe && sameView();
      TaskTraceApproval.bind(root, { trace: entry.trace, opts: {
        taskId: id,
        isCurrent: sameView,
        onApprovalDetails: (approvalId, item) => {
          if (!current() || !entry.trace?.approvals?.some(row => row.id === approvalId)) return;
          if (item && (String(item.taskId || item.task?.id || '') !== String(id) || item.id !== approvalId)) return;
          const key = reviewerKey(id, approvalId), reviewer = String(item?.assignment?.userId || '');
          if ((approvalReviewers.get(key) || '') === reviewer) return;
          if (reviewer) approvalReviewers.set(key, reviewer);
          else approvalReviewers.delete(key);
          // Detail hydration may run while cards are being bound. Reorder only
          // after that render completes, and never apply a late account response.
          Promise.resolve().then(() => { if (current()) invalidate(); });
        },
        onAcceptanceOpened: (approvalId, mode) => {
          if (boundEpoch !== epoch) return;
          const key = acceptanceKey(id, approvalId);
          acceptanceHandoffs.set(key, mode || 'manual');
          const review = entry.trace?.approvals?.find(row => row.id === approvalId);
          approvalResults.set(key, { ...(savedHandoff(entry, review || {}) || {decision: mode || 'manual'}), taskId: id, approvalId });
          invalidate();
        },
        onAcceptanceClosed: (block, outcome) => {
          if (boundEpoch !== epoch || !outcome) return false;
          const approvalId = block.getAttribute('data-tfd-approval-id');
          if (!entry.trace?.approvals?.some(approval => approval.id === approvalId && approval.action === 'review')) return false;
          const key = acceptanceKey(id, approvalId);
          if (outcome.decision === 'reject') rejectedId = approvalId.startsWith('direct:') ? outcome.reworkRequestId : approvalId;
          acceptanceHandoffs.set(key, outcome.decision);
          const review = entry.trace?.approvals?.find(row => row.id === approvalId);
          const opened = ['auto', 'manual'].includes(outcome.decision) ? savedHandoff(entry, review || {}) : null;
          approvalResults.set(key, { ...outcome, ...opened, taskId: id, approvalId });
          invalidate();
          return true;
        },
      }, refresh: async () => {
        await ctx._loadCollabTask(id);
        if (rejectedId && current()) ctx._offerReworkDraft?.(id, rejectedId);
      } });
    }

    return { reset, html: _acceptanceResultHtml, supersededText, pendingApprovals, resultsHtml, timeline, bind, bindApproval };
  }
  global.ChatAcceptanceResults = { create, resultMarker, forget, rememberHandoff };
})(window);
