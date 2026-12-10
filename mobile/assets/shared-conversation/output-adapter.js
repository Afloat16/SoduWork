(function (global) {
  'use strict';
  const deliveries = new Map();
  const statusSignatures = new WeakMap();
  let decorated = null;
  const session = () => global.soduWorkAPI.conversationSession;
  const active = () => global.NativeChat?.sessionInfo?.()?.ref;
  function cardSelection(card) {
    if (card?.dataset?.delivery) return global.ChatDeliveries?.deliverySelection?.(card) || {};
    try { return JSON.parse(card?.dataset?.mobileDeliverySelection || '{}'); }
    catch (_) { return {}; }
  }
  function matchesSelection(receipt, selected) {
    return selected.deliveryId && selected.revision
      ? receipt?.delivery?.id === selected.deliveryId && receipt.delivery.revision === selected.revision
      : selected.round > 0 && selected.executionRef && receipt?.round === selected.round && receipt.executionRef === selected.executionRef;
  }
  const draftCopy = ref => {
    const kind = global.SoduWorkMobileSession?.executionTarget?.(ref)?.runnerKind;
    return kind === 'work-computer'
      ? {action: '检查并安装', hint: '检查和编辑后安装到原电脑；已有插件将核对版本后更新。'}
      : kind === 'cloud'
      ? {action: '检查并提交审核', hint: '检查和编辑后提交企业审核，尚未安装。'}
      : {action: '检查插件草稿', hint: '打开草稿，确认内容和安装位置。'};
  };
  function reviewAttachmentDrafts(root, files, ref) {
    const attachments = new Map((files || []).filter(file => file.mobileAttachmentId && file.pluginDraft)
      .map(file => [file.pluginIdentity, file]));
    for (const card of root.querySelectorAll('.nplugin-draft[data-plugin-draft-identity]')) {
      const file = attachments.get(card.dataset.pluginDraftIdentity);
      const previous = card.querySelector('[data-mobile-review-plugin-draft]');
      const install = card.querySelector('[data-install-plugin-draft]');
      if (file && (file.pluginInstallable === false || file.pluginValidation && file.pluginValidation.state !== 'ready')) {
        previous?.remove();
        install?.remove();
        continue;
      }
      // Hub attachments have no desktop-local validation job. Their separate
      // review action opens the authorized native reader and never installs.
      if (!file || file.pluginValidation || install) {
        previous?.remove();
        continue;
      }
      if (previous) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn-mini primary';
      button.dataset.mobileReviewPluginDraft = file.artifactId;
      button.dataset.pluginDraftRef = ref;
      button.textContent = '检查插件草稿';
      const hint = card.querySelector('.nplugin-draft-copy span');
      if (hint) hint.textContent = draftCopy(ref).hint;
      const copy = card.querySelector('.nplugin-draft-copy');
      if (copy) copy.after(button);
    }
  }
  function updateLibraryButtons(root, ref) {
    for (const button of root.querySelectorAll('[data-mobile-delivery-action]')) {
      if (button.dataset.mobileDeliveryAction !== 'saveLibrary') continue;
      const selected = cardSelection(button.closest('[data-delivery],[data-mobile-delivery-status]'));
      const saved = matchesSelection(session().deliveryState(ref), selected) ? session().libraryState?.(ref) : null;
      const text = saved?.saved ? '✓ 已保存到' + (saved.location || '资料库') : '保存到资料库';
      if (button.textContent !== text) button.textContent = text;
      button.title = saved?.saved ? (saved.location || '已保存到资料库') : '保存到资料库';
      button.disabled = saved?.saved === true;
      button.dataset.mobileLibrarySaved = String(saved?.saved === true);
    }
  }
  const desktopDecorate = global.ChatDeliveries?.decorate;
  if (desktopDecorate) global.ChatDeliveries.decorate = (root, files, ref, snapshot = {}) => {
    desktopDecorate(root, files, ref, snapshot.workflowTaskId
      ? {...snapshot, cloudHandoff: {taskId: snapshot.workflowTaskId}} : snapshot);
    if (!snapshot.workflowTaskId) root.querySelectorAll('[data-delivery]').forEach(card => {
      const message = card.closest?.('.nmsg.ai');
      if (!message || message.dataset.deliveryCurrent === 'false' ||
          (message.dataset.outputTask && message.dataset.outputTask !== snapshot.cloudHandoff?.taskId)) return;
      const continuation = card.querySelector('[data-delivery-continue]');
      if (continuation) { continuation.textContent = '继续完善'; continuation.setAttribute('aria-label', '继续完善'); continuation.title = '在当前会话继续完善成果'; }
      if (card.querySelector('[data-mobile-delivery-actions]')) return;
      const actions = document.createElement('div'); actions.dataset.mobileDeliveryActions = '';
      const add = (action, label) => {
        const button = document.createElement('button'); button.type = 'button';
        button.dataset.mobileDeliveryAction = action;
        if (action === 'preview') button.dataset.mobileDeliveryPreview = '';
        button.textContent = label; actions.append(button);
      };
      const delivery = session().deliveryState(ref);
      if (delivery?.state === 'synced' && delivery.delivery?.id) add('preview', /\.html?$/i.test(delivery.delivery.entryPath || '') ? '预览网页' : '预览成果');
      add('download', '下载完整成果'); add('saveLibrary', '保存到资料库'); card.append(actions);
      const status = card.querySelector('[data-delivery-status]');
      if (status) status.textContent = '在手机查看或下载成果';
    });
    renderDeliveryStatus(root, files, ref, snapshot);
    updateLibraryButtons(root, ref);
    // Inline file mentions remain preview links, not repeated action bars.
    // Keep individual saves inside delivery cards, including historical output.
    root.querySelectorAll('[data-mobile-save-artifact]').forEach(button => {
      if (!button.closest('[data-delivery]')) button.remove();
    });
    root.querySelectorAll('[data-delivery] [data-open-app]').forEach(open => {
      if (open.parentElement?.querySelector('[data-mobile-save-artifact]')) return;
      const button = document.createElement('button'); button.type = 'button';
      button.dataset.mobileSaveArtifact = open.dataset.openApp; button.textContent = '保存';
      button.title = '保存到资料库'; button.setAttribute('aria-label', '保存到资料库');
      open.after(button);
    });

  };
  const hasPluginDraft = delivery => Array.isArray(delivery?.files) &&
    delivery.files.filter(row => /(?:^|\/)soduwork-plugin-draft\.json$/i.test(row.path || '')).length === 1;
  const pluginOnly = delivery => hasPluginDraft(delivery) && delivery.files.every(row =>
    /(?:^|\/)soduwork-plugin-draft\.json$/i.test(row.path || '') ||
    /^\.soduwork\/(?:delivery\.json$|plugins\/)/.test(row.path || ''));
  function renderDeliveryStatus(root, files, ref, snapshot) {
    const previous = [...root.querySelectorAll('[data-mobile-delivery-status]')];
    const discard = keep => previous.forEach(node => { if (node !== keep) node.remove(); });
    if (snapshot.execution?.running || (snapshot.status && !['idle', 'completed', 'done'].includes(snapshot.status))) return discard();
    let state = session().deliveryState(ref);
    if (snapshot.workflowTaskId || !state) return discard();
    if (!['pending', 'failed', 'synced', 'incomplete', 'removed', 'empty'].includes(state.state)) return discard();
    const taskId = snapshot.cloudHandoff?.taskId;
    const message = [...root.querySelectorAll('.nmsg.ai')].filter(node =>
      node.dataset.deliveryFinal !== 'false' && node.dataset.deliveryCurrent !== 'false' &&
      (!node.dataset.outputTask || node.dataset.outputTask === taskId)).at(-1);
    if (!message) return discard();
    const round = global.ChatDeliveries?.outputRound?.(message, snapshot) || 0;
    if (state.state === 'empty') {
      const requestedBuilder = round > 0 && snapshot.messages?.some(row =>
        row.role === 'user' && row.round === round && (row.mobileRequestedPluginDraft === true ||
          row.plugins?.some(plugin => plugin.pluginId === 'local:plugin-builder')));
      if (!requestedBuilder || state.round !== round || !state.executionRef ||
          files.some(file => file.pluginDraft && (!file.round || file.round === round)) ||
          message.querySelector('.nplugin-draft')) return discard();
    }
    const knownOutputs = files.filter(file => file.taskId === taskId && file.round > 0 &&
      file.primary !== false && file.role !== 'evidence');
    // A repeated collection receipt is not evidence of a new output. Use the
    // immutable attachment round even when no previous DOM survived reconnect.
    if (state.state !== 'empty' && round && knownOutputs.length && knownOutputs.every(file => file.round < round)) return discard();
    const collected = state.state === 'synced';
    const receiptRound = Number.isSafeInteger(state.round) && state.round > 0 ? state.round : 0;
    // Delivery polling can finish before the matching reply reaches the DOM.
    // Never attach another turn's receipt or use it to replace a plugin card.
    if (round && receiptRound && round !== receiptRound) return discard();
    // Legacy history without a verifiable turn retains a passive status. Its
    // original attachment cards remain usable through their own identities.
    if (!round || !receiptRound) state = {state: 'pending'};
    let existing = message.querySelector('[data-delivery]');
    const plugin = state.state === 'synced' && pluginOnly(state.delivery);
    const draftCard = message.querySelector('[data-install-plugin-draft]') || message.querySelector('[data-mobile-review-plugin-draft]');
    if (plugin) {
      // Plugin support files are not a second end-user deliverable. Keep the
      // capability-specific card; mixed bundles with real user files stay intact.
      existing?.remove(); existing = null;
      if (draftCard) return discard();
    }
    if (existing) {
      const actions = existing.querySelector('[data-mobile-delivery-actions]');
      if (state.state === 'synced' && state.delivery?.id && actions &&
          !actions.querySelector('[data-mobile-delivery-preview]')) {
        // A receipt can become available without changing the attachment index.
        const button = document.createElement('button'); button.type = 'button';
        button.dataset.mobileDeliveryAction = 'preview'; button.dataset.mobileDeliveryPreview = '';
        button.textContent = /\.html?$/i.test(state.delivery.entryPath || '') ? '预览网页' : '预览成果'; actions.append(button);
      }
      if (!draftCard && state.state === 'synced' && hasPluginDraft(state.delivery) && actions &&
          !actions.querySelector('[data-mobile-plugin-draft]')) {
        const button = document.createElement('button'); button.type = 'button';
        button.dataset.mobileDeliveryAction = 'draft'; button.dataset.mobilePluginDraft = '';
        button.textContent = draftCopy(ref).action; actions.append(button);
      }
      return discard();
    }
    // A text-only continuation may re-collect the same output bytes. The PC
    // decorator already retained that file under its earlier final reply;
    // do not revive it as a second mobile fallback under the latest reply.
    const shown = new Set([...root.querySelectorAll('[data-delivery]')]
      .filter(card => card.closest?.('.nmsg.ai')?.dataset.outputTask === taskId)
      .flatMap(card => [...card.querySelectorAll('[data-open-app]')].map(node => node.dataset.openApp)));
    const outputFiles = files.filter(file => file.primary !== false && file.role !== 'evidence');
    if (collected && outputFiles.length &&
        outputFiles.every(file => shown.has(file.artifactId || file.path))) return discard();
    // Retain focus and expanded details only for the same verified receipt and
    // owning message. Identity checks above still discard stale turn surfaces.
    const emptyDraft = state.state === 'empty';
    const canContinue = emptyDraft && snapshot.mobileAccess?.canSend === true;
    const signature = JSON.stringify([ref, state, plugin && draftCopy(ref), canContinue]);
    const kept = previous.find(node => node.parentElement === message && statusSignatures.get(node) === signature);
    if (kept) return discard(kept);
    discard();
    const card = document.createElement('section');
    statusSignatures.set(card, signature);
    card.className = 'ndelivery mobile-delivery'; card.dataset.mobileDeliveryStatus = '';
    const title = document.createElement('h3'); title.textContent = plugin || emptyDraft ? '插件草稿' : '交付成果';
    const label = document.createElement('p'); label.setAttribute('role', 'status');
    const delivery = state.state === 'synced' && state.delivery;
    label.dataset.mobileDeliveryCopy = '';
    title.dataset.mobileDeliveryCopy = '';
    label.textContent = emptyDraft ? '本轮未生成草稿文件，暂时无法安装。'
      : plugin ? draftCopy(ref).hint : delivery?.id ? '成果已收集，可查看或下载。'
      : state.state === 'pending'
        ? '执行已结束，但服务端尚未确认成果已收集完成，暂时无法预览或下载。'
        : state.state === 'incomplete' ? '本轮未完成，过程记录已保留。'
        : state.state === 'removed' ? '成果已移除，暂时无法下载。'
        : '成果尚未收集完成，请查看错误详情。';
    card.append(title, label);
    // Display receipt metadata, never a task prompt masquerading as a file name.
    const filename = !plugin && delivery?.id && (delivery.filename || delivery.entryPath);
    if (typeof filename === 'string' && filename.trim()) {
      const file = document.createElement('p'); file.dataset.mobileDeliveryFile = '';
      file.setAttribute('translate', 'no'); file.textContent = filename; card.append(file);
    }
    if (!delivery?.id && state.error) {
      const details = document.createElement('details'); details.dataset.mobileDeliveryError = '';
      const summary = document.createElement('summary'); summary.dataset.mobileDeliveryCopy = '';
      summary.textContent = '查看错误详情';
      const error = document.createElement('p'); error.setAttribute('translate', 'no');
      error.textContent = String(state.error); details.append(summary, error); card.append(details);
    }
    const actions = document.createElement('div'); actions.dataset.mobileDeliveryActions = '';
    const add = (action, text) => {
      const button = document.createElement('button'); button.type = 'button';
      button.dataset.mobileDeliveryAction = action; button.dataset.mobileDeliveryCopy = '';
      if (action === 'preview') button.dataset.mobileDeliveryPreview = '';
      if (action === 'draft') button.dataset.mobilePluginDraft = '';
      button.textContent = text; actions.append(button);
    };
    if (delivery?.id) {
      if (plugin) {
        add('draft', draftCopy(ref).action);
        add('download', '下载草稿文件');
      } else {
        add('preview', /\.html?$/i.test(delivery.entryPath || '') ? '预览网页' : '预览成果');
        add('download', '下载完整成果');
        add('saveLibrary', '保存到资料库');
        if (!draftCard && hasPluginDraft(delivery)) add('draft', draftCopy(ref).action);
      }
    } else if (canContinue) {
      const button = document.createElement('button');
      button.type = 'button'; button.dataset.mobileContinuePlugin = ref;
      button.dataset.mobileDeliveryCopy = '';
      button.textContent = '继续制作'; actions.append(button);
    } else if (!emptyDraft && state.retryable === true) add('sync', '重新收集成果');
    card.dataset.mobileDeliverySelection = JSON.stringify({round: state.round, executionRef: state.executionRef,
      deliveryId: delivery?.id, revision: delivery?.revision});
    card.append(actions); message.append(card);
  }
  // PC receives local files plus task attachments. Mobile already projects the
  // current task's authorized attachments into artifacts, so do not add them a
  // second time in the PC share card. Other linked tasks retain their index.
  const desktopMention = global.ChatMateMention?.create;
  if (desktopMention) global.ChatMateMention.create = options => desktopMention({
    ...options,
    context: () => {
      const context = options.context?.();
      if (!context) return context;
      const taskId = global.SoduWorkMobileSession.taskId(context.ref);
      return {...context, taskIds: (context.taskIds || []).filter(id => id !== taskId),
        api: {...context.api, outputs: async ref => {
          const index = await context.api.outputs(ref);
          return {...index, artifacts: index.shareArtifacts || index.artifacts || []};
        }},
      };
    },
  });
  const desktopDecorateOutputs = global.ChatOutputLinks.decorate;
  if (desktopDecorateOutputs) global.ChatOutputLinks.decorate = (html, files, ref, snapshot = {}, previousRoot) => {
    decorated = {files, ref, snapshot};
    const result = desktopDecorateOutputs(html, files, ref, snapshot, previousRoot);
    // PC may return early for an empty index and builds cards in a detached div.
    // Wait for its DOM patch, then update only the actual active mobile list.
    Promise.resolve().then(() => global.SoduWorkMobileOutputs.deliveryChanged(ref));
    return result;
  };
  const desktopLoad = global.ChatOutputLinks.load;
  function stableAttachments(rows) {
    const last = new Map();
    return [...rows].sort((a, b) => (Number(a.evidenceMeta?.round) || 0) - (Number(b.evidenceMeta?.round) || 0) ||
      String(a.createdAt || '').localeCompare(String(b.createdAt || ''))).filter(row => {
      const key = JSON.stringify([row.taskId, row.sourceRef, row.filename, row.role]);
      const hash = row.evidenceMeta?.sha256 || row.sha256 || '';
      if (!row.sourceRef || !row.evidenceMeta?.round || !/^[a-f0-9]{64}$/i.test(hash) ||
          /^soduwork-plugin-draft\.json$/i.test(row.filename || '')) { last.delete(key); return true; }
      const version = JSON.stringify([row.size, hash.toLowerCase()]);
      const previous = last.get(key); last.set(key, version);
      return previous !== version;
    });
  }
  const mobileFiles = files => [...new Map(files.map(file => {
    if (!file.taskId || !file.attachmentId) return [file.artifactId || file.path, file];
    const result = {...file, mobileAttachmentId: file.attachmentId, remoteMaterialized: true};
    if (/^soduwork-plugin-draft\.json$/i.test(result.name || '')) {
      result.pluginDraft = true;
      result.pluginName = '插件草稿';
      if (file.evidenceMeta?.pluginValidation) result.pluginValidation = file.evidenceMeta.pluginValidation;
      if (file.evidenceMeta?.pluginInstallable === false) result.pluginInstallable = false;
      // Attachment identity stays authoritative; never infer identity from a display name.
      result.pluginIdentity = result.artifactId;
      result.mobileTaskId = result.taskId;
      delete result.taskId;
    }
    delete result.attachmentId;
    return [result.artifactId, result];
  })).values()];
  // The desktop loader also merges task IDs discovered in messages. Normalize
  // that merged index at the host boundary so all reads use mobile file access.
  global.ChatOutputLinks.load = async (api, ref, taskIds, previous, hub) => mobileFiles(await desktopLoad(
    api, ref, taskIds, previous, hub?.listAttachments ? {...hub,
      listAttachments: async id => stableAttachments(await hub.listAttachments(id))} : hub));
  global.SoduWorkMobileOutputs = {
    deliveryChanged(ref) {
      // An unchanged (often empty) file list does not repaint the PC transcript.
      // Update this mobile status surface independently of artifact identity.
      const root = document.getElementById?.('nchatList');
      if (decorated?.ref === ref && root?.isConnected && active() === ref) {
        reviewAttachmentDrafts(root, decorated.files, ref);
        root.querySelectorAll('[data-install-plugin-draft]').forEach(button => {
          button.textContent = draftCopy(ref).action;
          const hint = button.closest?.('.nplugin-draft')?.querySelector('.nplugin-draft-copy span');
          if (hint) hint.textContent = draftCopy(ref).hint;
        });
        renderDeliveryStatus(root, decorated.files, ref, decorated.snapshot);
        updateLibraryButtons(root, ref);
      }
    },
    shareIndex(files, result, runtimeRef) {
      const delivery = result?.state === 'synced' && result.delivery;
      if (!runtimeRef || delivery?.kind !== 'bundle' || !delivery.id || !Array.isArray(delivery.files)) return files;
      // Only collapse exact authorized manifest matches; basename/size alone
      // across other turns cannot identify a file as a member of this bundle.
      const members = files.filter(file => file.round > 0 && file.round === result.round &&
        file.sourceRef === result.executionRef && file.sourceRef === runtimeRef &&
        delivery.files.some(row => row.path === file.relative && row.size === file.size) &&
        files.filter(other => other.sourceRef === runtimeRef && other.relative === file.relative).length === 1);
      if (!members.some(file => file.relative === delivery.entryPath)) return files;
      const bundled = new Set(members);
      return [{artifactId: 'mobile-delivery:' + delivery.id, deliveryId: delivery.id,
        name: delivery.filename, relative: delivery.filename, size: delivery.size,
        at: Number(delivery.createdAt) || Date.parse(delivery.createdAt || '') || 0, kind: 'delivery-bundle'},
        ...files.filter(file => !bundled.has(file))];
    },
    async normalize(taskId, rows) {
      // Reuse desktop classification, stable IDs and evidence filtering.
      // Fetch before entering load(): errors must not become an empty index.
      const files = await desktopLoad(
        {outputs: async () => ({ok: true, files: []})}, '', [taskId], [],
        {listAttachments: async () => stableAttachments(rows)});
      return mobileFiles(files);
    },
    remember(taskId, result) {
      if (result?.delivery?.id) deliveries.set(result.delivery.id, taskId);
    },
  };
  global.LibraryDelivery = {
    async open(id) {
      const taskId = deliveries.get(id);
      if (!taskId) throw Error('成果已变化，请重新打开会话');
      return global.SoduWorkMobileBridge.call('openDelivery', {taskId, deliveryId: id});
    },
  };
  global.openConversationPluginDraft = async (ref, target, button) => {
    if (button?.disabled) return;
    if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); }
    try {
      const result = await session().pluginDraft(ref, target);
      if (result?.ok === false) throw Error(result.reason || '草稿未能打开');
      if (result?.ok === true) global.petSay?.(result.message || '插件草稿已保存');
    } catch (error) { global.petSay?.(error.message || '草稿未能打开，请重试'); }
    finally { if (button) { button.disabled = false; button.removeAttribute('aria-busy'); } }
  };
  // Keep the shared card and message markup; replace only desktop file actions.
  document.addEventListener('click', async event => {
    const continuation = event.target.closest?.('[data-mobile-continue-plugin]');
    if (continuation?.dataset.mobileContinuePlugin) {
      event.preventDefault(); event.stopImmediatePropagation();
      const ref = continuation.dataset.mobileContinuePlugin;
      const selected = cardSelection(continuation.closest('[data-mobile-delivery-status]'));
      const allowed = () => {
        const receipt = session().deliveryState(ref);
        if (ref !== active() || receipt?.state !== 'empty' || !matchesSelection(receipt, selected)) return false;
        // History may redraw while the original computer loads its catalog.
        return [...document.querySelectorAll('[data-mobile-continue-plugin]')].some(button =>
          button.dataset.mobileContinuePlugin === ref &&
          matchesSelection(receipt, cardSelection(button.closest('[data-mobile-delivery-status]'))));
      };
      if (continuation.disabled || global.SoduWorkMobileComposerActions?.preparingBuilder?.() || !allowed()) return;
      continuation.disabled = true;
      try { await global.SoduWorkMobileComposerActions.continuePlugin(allowed); }
      catch (error) {global.petSay?.(error.message || '插件开发助手暂不可用');}
      finally { continuation.disabled = false; }
      return;
    }
    const review = event.target.closest?.('[data-mobile-review-plugin-draft]');
    if (review?.dataset.mobileReviewPluginDraft) {
      event.preventDefault(); event.stopImmediatePropagation();
      if (review.dataset.pluginDraftRef === active()) {
        await global.openConversationPluginDraft(active(), review.dataset.mobileReviewPluginDraft, review);
      }
      return;
    }
    const button = event.target.closest?.('[data-output-image],[data-open-app],[data-mobile-save-artifact],[data-delivery-open],[data-delivery-archive],[data-delivery-retry],[data-mobile-delivery-action]');
    if (!button || button.disabled) return;
    event.preventDefault(); event.stopImmediatePropagation();
    const ref = active(); if (!ref) return;
    button.disabled = true; button.setAttribute('aria-busy', 'true');
    try {
      const selected = cardSelection(button.closest('[data-delivery],[data-mobile-delivery-status]'));
      const result = button.dataset.mobileDeliveryAction
        ? await session().deliveryAction(ref, button.dataset.mobileDeliveryAction, selected)
        : button.hasAttribute('data-output-image')
        ? await session().artifactAction(ref, button.dataset.outputImage, 'open')
        : button.hasAttribute('data-mobile-save-artifact')
        ? await session().artifactAction(ref, button.dataset.mobileSaveArtifact, 'saveLibrary')
        : button.hasAttribute('data-open-app')
        ? await session().artifactAction(ref, button.dataset.openApp, 'open')
        : await session().deliveryAction(ref, button.hasAttribute('data-delivery-retry') ? 'sync' : button.hasAttribute('data-delivery-open') ? 'preview' : 'download', selected);
      if (result?.ok === false) throw Error(result.reason || '成果未能打开');
    } catch (error) { global.petSay?.(error.message || '成果未能打开，请重试'); }
    finally {
      button.disabled = false; button.removeAttribute('aria-busy');
      global.SoduWorkMobileOutputs.deliveryChanged(ref);
    }
  }, true);
})(window);
