/* Final-file delivery collection for local and cloud conversations.
 * The task remains authoritative; this card is the single, durable result set
 * that can be previewed, opened locally and saved to the library.
 */
(function (global) {
  'use strict';
  const groups = new Map(), jobs = new Map(), localJobs = new Map(), completed = new Set();
  let inspectTail = Promise.resolve();
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const key = file => file && (file.artifactId || file.attachmentId || file.path || file.relative || file.name) || '';
  const scope = () => global.SoduWorkAPI?.taskStorageKey?.('ops') || '';
  const announceLibraryChange = detail => {
    global.dispatchEvent?.(new CustomEvent('soduwork-library-changed', { detail: detail || {} }));
    try { global.soduWorkAPI?.broadcast?.('library', detail || {}); } catch (_) { /* Optional outside the desktop bridge. */ }
  };
  const size = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n ? Math.max(1, Math.round(n / 1024)) + ' KB' : '';
  const totalSize = files => files.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
  const jobKey = (ref, files) => JSON.stringify([scope(), ref, files.map(f => [key(f), f.at || 0, f.size || 0])]);
  const text = Object.freeze({
    title: '成果', cloud: '\u4e91\u7aef', local: '\u672c\u673a',
    preview: '\u9884\u89c8\u6210\u679c', openWeb: '\u6253\u5f00\u7f51\u9875\u9884\u89c8', file: '\u6587\u4ef6', files: '\u4e2a\u6587\u4ef6',
    preparing: '\u6b63\u5728\u51c6\u5907\u6210\u679c', saved: '\u5df2\u4fdd\u5b58',
    savedCrossDevice: '\u5df2\u540c\u6b65 \u00b7 \u53ef\u8de8\u8bbe\u5907\u67e5\u770b',
    collecting: '\u6b63\u5728\u6536\u96c6', retry: '\u91cd\u8bd5\u540c\u6b65',
    save: '\u4fdd\u5b58\u5230\u8d44\u6599\u5e93',
    structure: '\u4fdd\u7559\u76ee\u5f55\u7ed3\u6784',
    localSaved: '\u6587\u4ef6\u5728\u672c\u673a \u00b7 \u5df2\u4fdd\u5b58\u5230\u8d44\u6599\u5e93',
    localFiles: '\u6587\u4ef6\u5728\u672c\u673a',
  });
  const folderIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5V5.8c0-.7.6-1.3 1.3-1.3h5l2 2H19c.8 0 1.5.7 1.5 1.5v9.8c0 .9-.7 1.7-1.7 1.7H5.2c-.9 0-1.7-.8-1.7-1.7V7.5Z"/><path d="M3.5 9h17"/></svg>';
  const localIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/></svg>';
  const archiveIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M10 4v3h3v3h-3v3h3v4h-3v-4"/></svg>';
  const saveIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.5 18.25h9a4.25 4.25 0 0 0 .56-8.46A5.75 5.75 0 0 0 6.2 8.5a4.9 4.9 0 0 0 1.3 9.75Z"/><path d="M12 16V9.5m-2.5 2.5L12 9.5l2.5 2.5"/></svg>';
  const exportIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v11m-4-4 4 4 4-4M4 15v5h16v-5"/></svg>';
  const savedIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l4 4L19 6"/></svg>';
  const tx = source => global.SoduWorkI18n?.t(source, source) || source;
  const action = (attr, label, glyph, hidden = false) => '<button type="button" class="ndelivery-action" ' + attr +
    (hidden ? ' hidden' : '') + ' aria-label="' + esc(label) + '" title="' + esc(label) + '">' + glyph + '<span class="ndelivery-action-label">' + esc(label) + '</span></button>';
  function icon(file) {
    return global.SoduWorkLibraryFileIcons?.markup?.({ filename: file.name || file.relative || '', contentType: file.contentType }) ||
      '<span class="ndelivery-extension">' + esc((file.name || '').split('.').pop().toUpperCase().slice(0, 6)) + '</span>';
  }
  function outputRound(message, snapshot) {
    const match = /^message:(\d+)$/.exec(message.dataset.chatNode || '');
    const round = match && snapshot.messages?.[Number(match[1])]?.round;
    return Number.isSafeInteger(round) && round > 0 ? round : 0;
  }
  function groupFiles(files, taskId, ownerRound = 0) {
    let candidates = (files || []).filter(f => (f.taskId || f.cloudTaskId || '') === (taskId || '') &&
      !f.processEvidence && (!f.pluginDraft || f.skillPackage && /\.skill$/i.test(f.name || f.relative || f.path || '')) &&
      f.role !== 'evidence' && (taskId ? f.role === 'supporting' || f.primary !== false || f.remoteMaterialized : f.primary !== false));
    if (taskId) {
      const round = ownerRound || Math.max(0, ...candidates.map(f => Number(f.round) || 0));
      candidates = candidates.filter(f => (Number(f.round) || 0) === round).sort((a, b) => String(a.at).localeCompare(String(b.at)));
    }
    /* Attachment filenames are not unique in a multi-file delivery (for
     * example docs/README.md and examples/README.md). Deduplicating task
     * outputs by display name silently dropped one of those results. The
     * opaque artifact/attachment id is the stable identity; the path/name is
     * only a fallback for legacy rows. */
    return [...new Map(candidates.map(f => [taskId
      ? (f.artifactId || f.attachmentId || f.relative || f.name)
      : key(f), f])).values()];
  }
  function artifactUrlFor(value, snapshot) {
    const url = String(value || '').trim();
    // A cloud runner commonly reports localhost:<port>. That address belongs
    // to the runner, not the user's computer. Reuse the target metadata and
    // rewrite only loopback hosts before presenting the preview link.
    if (!/^https?:\/\//i.test(url)) return '';
    try {
      const parsed = new URL(url);
      if (!/^https?:$/.test(parsed.protocol)) return '';
      const loopback = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::\]|\[::1\])$/i.test(parsed.hostname);
      const target = snapshot?.cloudHandoff?.target || snapshot?.execution?.target || {};
      const cloudHost = String(target.host || target.address || target.runnerHost || '').trim();
      if (loopback && !cloudHost) return '';
      if (loopback && !/^[a-z0-9][a-z0-9._-]{0,252}$/i.test(cloudHost)) return '';
      if (loopback) parsed.hostname = cloudHost;
      return parsed.href.slice(0, 2000);
    } catch (_) { return ''; }
  }
  function appendArtifactUrl(message, url) {
    if (!message || !url || message.querySelector('[data-cloud-artifact-url]')) return;
    const doc = message.ownerDocument, card = doc.createElement('section');
    card.className = 'ndelivery ndelivery-url';
    card.dataset.cloudArtifactUrl = url;
    card.setAttribute('aria-label', text.title);
    card.innerHTML = '<header><span class="ndelivery-icon">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.1.1l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.1-.1l-2 2A5 5 0 0 0 12 20l1.1-1.1"/></svg>' +
      '</span><div class="ndelivery-heading"><small>' + text.title + '</small>' +
       '<button type="button" data-cloud-artifact-url="' + esc(url) + '" title="' + esc(url) + '"><b>' +
       text.openWeb + '</b></button><div class="ndelivery-meta">' + esc(url) + '</div></div></header>' +
       '<footer><span data-delivery-status role="status">点击在右侧打开</span></footer>';
    message.appendChild(card);
  }
  function isSettled(snapshot = {}) {
    const execution = snapshot.execution || {};
    // Recorded tools cannot execute in a passive view. Their missing receipts
    // still govern continuation, but do not block reading verified files.
    const passive = snapshot.localReplica === true && execution.readOnly === true;
    const latestUser = (Array.isArray(snapshot.messages) ? snapshot.messages : []).findLastIndex(message => message?.role === 'user');
    return (!snapshot.status || ['idle', 'completed', 'done'].includes(snapshot.status)) &&
      !snapshot.deliveryPending && !snapshot.pendingUi && !execution.running && !execution.stopped &&
      !execution.limitRequest && !['executing', 'implementing', 'reviewing', 'repairing', 'blocked'].includes(execution.quality?.phase) &&
      (passive || !(Array.isArray(snapshot.tools) ? snapshot.tools : []).some(tool => tool?.state === 'running' && (Number(tool.after) || 0) >= latestUser));
  }
  function joinPreviews(message, card) {
    // Evidence remains visible above the delivery without entering its saved files.
    if (!card) return;
    [...message.querySelectorAll('.noutput-image')]
      .filter(node => node.closest('.nmsg.ai,[data-task-stream]') === message && !node.closest('.nacceptance-result,.noutput-gallery'))
      .forEach(node => message.insertBefore(node, card));
  }
  function fileList(doc, rows, originalOf, { bundle = false } = {}) {
    // Packages stay ahead of their members, including asynchronously inspected manifests.
    const isArchive = file => file.kind === 'archive' || /\.zip$/i.test(String(file.path || file.relative || file.name || ''));
    rows = rows.slice().sort((left, right) => Number(isArchive(right)) - Number(isArchive(left)));
    const container = doc.createElement('div');
    container.setAttribute('data-delivery-file-list', '');
    const list = items => {
      const ul = doc.createElement('ul');
      for (const row of items) {
        const original = originalOf(row), li = doc.createElement('li');
        const link = doc.createElement(original ? 'button' : 'span');
        if (original) { link.type = 'button'; link.dataset.openApp = key(original); }
        else link.className = 'ndelivery-supporting';
        const name = doc.createElement('span'), amount = doc.createElement('small');
        name.setAttribute('data-user-content', '');
        const path = String(row.relative || row.name || row.path || '');
        if (bundle && typeof global._fileIcon === 'function') {
          const glyph = doc.createElement('span');
          glyph.className = 'ndelivery-member-icon';
          glyph.setAttribute('aria-hidden', 'true');
          glyph.innerHTML = global._fileIcon(path, row.contentType);
          link.appendChild(glyph);
        }
        const start = bundle ? Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1 : 0;
        if (start) {
          const directory = doc.createElement('span');
          directory.className = 'ndelivery-directory';
          directory.textContent = path.slice(0, start);
          name.appendChild(directory);
          name.appendChild(doc.createTextNode(path.slice(start)));
        } else name.textContent = path;
        amount.textContent = size(row.size);
        link.appendChild(name); link.appendChild(amount); li.appendChild(link);
        ul.appendChild(li);
      }
      return ul;
    };
    // The package summary toggles its entire manifest. Loose history files
    // still use the three-item preview and separate disclosure.
    container.appendChild(list(bundle ? rows : rows.slice(0, 3)));
    if (!bundle && rows.length > 3) {
      const more = doc.createElement('details'), summary = doc.createElement('summary');
      more.className = 'ndelivery-more';
      for (const [className, label] of [['nfiles-expand-label', '更多'], ['nfiles-collapse-label', '收起']]) {
        const span = doc.createElement('span'); span.className = className; span.textContent = tx(label);
        summary.appendChild(span);
      }
      more.appendChild(summary); more.appendChild(list(rows.slice(3))); container.appendChild(more);
    }
    return container;
  }
  function installMembers(root, files, draft, owner, snapshot) {
    // Legacy session backups can have a synthetic turn per file. A declared
    // member can therefore outlive the install card's turn as a separate ZIP.
    const covered = new Map();
    if (!draft.relative || !draft.pluginDeliveryPaths?.length) return covered;
    const members = new Set(draft.pluginDeliveryPaths);
    const directory = draft.relative.slice(0, draft.relative.lastIndexOf('/') + 1);
    const current = new Map(files.filter(file => !file.versionId && !file.taskId && !file.cloudTaskId &&
      members.has(file.relative)).map(file => [file.relative, file]));
    for (const file of current.values()) {
      if (!file.deleted && file.pluginRelativePath && directory + file.pluginRelativePath === file.relative) covered.set(key(file), file);
    }
    const backups = files.filter(file => file.versionId && file.originalArtifactId && members.has(file.relative) &&
      !file.taskId && !file.cloudTaskId && /^(?:legacy|pi)-archive:/.test(file.turnId) && !Number.isSafeInteger(file.userMessageIndex));
    if (!backups.length) return covered;
    const assigned = new Set([...root.querySelectorAll('.nmsg.ai,[data-task-stream]')].filter(reply => reply !== owner)
      .flatMap(reply => (reply.dataset.deliveryArchiveIds || '').split(' ')));
    const turn = owner && historyDeliveryTurns(snapshot, [owner]).find(row => row.reply === owner);
    const candidates = new Map();
    for (const file of backups) {
      const original = current.get(file.relative);
      const after = original?.change?.after;
      if (original && (original.deleted || key(original) !== file.originalArtifactId || !file.at ||
          original.at !== file.at || original.size !== file.size)) continue;
      if (after?.exists && after.path === file.relative && after.hash && after.hash !== file.versionHash) continue;
      // Equal timestamps and sizes cannot distinguish competing frozen bytes.
      candidates.set(file.relative, candidates.has(file.relative) ? null : file);
    }
    for (const file of candidates.values()) {
      if (!file || assigned.has(key(file))) continue;
      const original = current.get(file.relative);
      if ([file, original].some(row => row?.pluginRelativePath && directory + row.pluginRelativePath !== file.relative)) continue;
      // A compacted index may omit the original. Require a verified loose
      // member or a bounded installation reply, never just a matching name.
      if (!original?.pluginRelativePath && !file.pluginRelativePath &&
          !(turn?.start > 0 && file.at >= turn.start && file.at <= turn.end)) continue;
      covered.set(key(file), file);
    }
    return covered;
  }
  function filesOutsideInstallCards(root, files, ref, snapshot, resolvedInstalls) {
    const drafts = files.filter(file => file.pluginDraft);
    if (!drafts.length) return files;
    const byId = new Map(drafts.map(file => [key(file), file]));
    const history = snapshot.history || {}, messages = snapshot.messages || [];
    const singleTurn = !snapshot.historyRecovery?.incomplete && !history.truncated && !history.messageStart &&
      (history.totalMessages == null || history.totalMessages === messages.length) &&
      messages.filter(message => message.role === 'user').length === 1;
    for (const card of root.querySelectorAll('.nplugin-draft[data-chat-node]')) {
      const draft = byId.get(card.dataset.chatNode.slice('plugin-draft:'.length));
      if (!draft) continue;
      const paths = new Set([draft.relative, ...(draft.pluginDeliveryPaths || [])].filter(Boolean));
      const owner = card.closest('.nmsg.ai');
      const members = installMembers(root, files, draft, owner, snapshot);
      // Older drafts omit the member list. Until it arrives, a linked demo
      // cannot be distinguished from an independently delivered document.
      if (owner && Array.isArray(draft.pluginDeliveryPaths) && !snapshot.cloudHandoff?.taskId &&
          !owner.dataset.outputTask && !draft.taskId && !draft.cloudTaskId)
        resolvedInstalls.add(owner);
      const turns = new Set(files.filter(file => file.versionId && file.originalArtifactId === key(draft) &&
        file.at === draft.at && file.size === draft.size).map(file => file.turnId));
      if (owner?.dataset.deliveryTurn) turns.add(owner.dataset.deliveryTurn);
      // Remove carried package members without discarding independent results.
      for (const carried of (owner || root).querySelectorAll('[data-delivery]')) {
        const group = groups.get(carried.dataset.delivery);
        if (group?.ref !== ref || group.scope !== scope() || group.taskId) continue;
        const keep = group.files.filter(file => {
          if (!paths.has(file.relative)) return true;
          if (owner && (!file.versionId || turns.has(file.turnId))) return false;
          // A standalone card has no turn to claim. Replace only an unchanged
          // member, never an earlier, separately delivered revision.
          const member = members.get(key(file));
          return !member || member.relative !== file.relative || member.at !== file.at || member.size !== file.size;
        });
        if (keep.length !== group.files.length) {
          if (keep.length) carried.replaceWith(deliveryCard(root.ownerDocument, keep, ref, snapshot));
          else carried.remove();
        }
      }
      // Hide only the files represented by this install card. A different
      // turn may have independently delivered the same relative filename.
      files = files.filter(file => {
        if (file.taskId || !paths.has(file.relative)) return true;
        if (file === draft) return false;
        if (file.versionId) return !turns.has(file.turnId) && !members.has(key(file)) && !(singleTurn && !turns.size);
        return !snapshot.localReplica && owner?.dataset.deliveryCurrent === 'false' && file.changedInTurn;
      });
    }
    return files;
  }
  function recoverNamedDeliveries(root, files) {
    // Older archives kept named results as secondary files. A link resolved
    // to that immutable version in its own final answer can recover the card.
    const policy = global.ChatNamedDeliverables;
    if (!policy) return files;
    const siteTurns = new Set(files.filter(file => file.versionId && file.kind === 'website' &&
      !file.deleted && !file.processEvidence).map(file => file.turnId));
    const candidates = new Map(files.filter(file => file.versionId && file.artifactId && file.turnId &&
      file.primary === false && !file.deleted && !file.processEvidence && !file.workingNote && !file.failedTurn &&
      !file.previewOf && !file.requirementScreenshot && !file.pluginDraft && !file.taskId && !file.cloudTaskId &&
      (!file.role || file.role === 'output') && policy.generic(file.relative)).map(file => [key(file), file]));
    if (!candidates.size) return files;
    const named = new Set();
    for (const link of root.querySelectorAll('.nmsg.ai[data-delivery-final="true"] .ntext button.noutput-inline[data-open-app]')) {
      const file = candidates.get(link.dataset.openApp);
      if (!file) continue;
      const reply = link.closest('.nmsg.ai');
      if (reply?.dataset.deliveryTurn !== file.turnId || link.closest('pre,blockquote,del,.ntool,.nthink,.nacceptance-result')) continue;
      const afterTool = reply.querySelector('.nmessage-footer [data-copy-after-block]')?.dataset.copyAfterBlock;
      if (afterTool !== undefined && Number(link.closest('.ntext').dataset.block) <= Number(afterTool)) continue;
      // Prose linkification also recognizes a basename inside a longer path.
      // Only a whole filename or an exact Markdown destination is a nomination.
      if (link.dataset.exactDestination === 'false') continue;
      if (link.dataset.exactDestination !== 'true') {
        if (siteTurns.has(file.turnId) && policy.siteAsset(file.relative)) continue;
        const relative = file.relative.replace(/\\/g, '/');
        const code = link.closest('code');
        if (code) {
          if (code.textContent.trim().replace(/\\/g, '/').replace(/^\.\//, '') !== relative) continue;
        } else {
          const before = (link.previousSibling?.textContent || '').slice(-3);
          const after = (link.nextSibling?.textContent || '').slice(0, 2);
          const prose = (before + link.textContent + after).replace(/\\/g, '/');
          if (!policy.namesFile(prose, relative) && !policy.namesFile(prose, './' + relative)) continue;
        }
      }
      named.add(file);
    }
    return named.size ? files.map(file => named.has(file) ? { ...file, primary: true } : file) : files;
  }
  function publishedForReply(files, message) {
    const submission = message.dataset.deliverySubmission;
    // Only authenticated, conversation-bound attachment rows receive this marker.
    // Another turn's receipt cannot narrow a legacy workspace fallback.
    const receipts = submission ? files.filter(file => file.publishedTurnId === submission && file.taskId &&
      file.attachmentId && !file.processEvidence && ['output', 'supporting'].includes(file.role)) : [];
    return receipts.some(file => file.primary !== false && file.role === 'output' && file.category !== 'supporting') ? receipts : [];
  }
  function matchesMaterializedReceipt(file, receipts) {
    return file.remoteMaterialized === true && file.cloudTaskId && file.remoteAttachmentId && receipts.some(receipt =>
      receipt.taskId === file.cloudTaskId && receipt.attachmentId === file.remoteAttachmentId);
  }
  function belongsToReply(file, message, receipts) {
    return !file.processEvidence && (file.versionId && file.turnId === message.dataset.deliveryTurn ||
      matchesMaterializedReceipt(file, receipts));
  }
  function removeUnverifiedCards(message, receipts, ref, priorFiles) {
    // Receipts can arrive after a mutable workspace card was carried forward.
    for (const card of message.querySelectorAll('.ndelivery')) {
      const prior = groups.get(card.dataset.delivery);
      const represented = prior?.ref === ref && prior.scope === scope() ? prior.files : [];
      const authoritative = represented.some(file => !file.processEvidence && file.primary !== false && file.role !== 'supporting') &&
        represented.every(file => belongsToReply(file, message, receipts));
      if (authoritative) continue;
      represented.forEach(file => priorFiles?.delete(key(file)));
      card.remove();
    }
  }
  // Only ordinary local documents have a single current revision. A task
  // receipt, installation, media item or unassigned backup has its own owner.
  // Keep the full index for link resolution, preview and explicit exports.
  function fileSections(files, snapshot = {}) {
    const current = [], previous = [], other = [], latest = new Map();
    const indexed = new Set(files.filter(file => file.versionId && !file.deleted).map(file => file.versionId));
    // A published receipt is a separate row from its frozen local file.
    // Protect every submission it names, including in a mixed transcript.
    const submissions = new Set(files.map(file => file.publishedTurnId).filter(Boolean));
    const task = snapshot.cloudHandoff?.taskId || snapshot.taskId || snapshot.requirementContext ||
      snapshot.acceptanceReview || snapshot.requirementDeliveryReceipts?.tasks;
    const identity = file => !task && !file.taskId && !file.cloudTaskId && !file.publishedTurnId && !file.requirementTurn &&
      !submissions.has(file.turnId) && !file.pluginDraft && !file.matePlugin &&
      !file.pluginRelativePath && !file.previewOf && !file.handoffFiles?.length &&
      ['document', 'website', 'pdf', 'presentation', 'spreadsheet'].includes(file.kind) && file.relative &&
      JSON.stringify([file.originalArtifactId || file.artifactId, file.kind, file.relative]);
    const primary = file => !file.deleted && !file.failedTurn && !file.workingNote && !file.processEvidence &&
      file.primary !== false && file.role !== 'supporting';
    for (const file of files) {
      if (!file.versionId || !file.turnId || !primary(file) || !Number.isSafeInteger(file.userMessageIndex)) continue;
      const id = identity(file);
      if (!id || !file.originalArtifactId) continue;
      const prior = latest.get(id);
      if (!prior || file.userMessageIndex > prior.userMessageIndex) latest.set(id, file);
    }
    for (const file of files) {
      const head = latest.get(identity(file));
      if (!task && !file.versionId && !file.pluginDraft && !file.taskId && !file.cloudTaskId &&
          !file.requirementTurn && !file.publishedTurnId && indexed.has(file.duplicateOfVersion)) continue;
      // Live paths remain accessible, even when their timestamps and sizes
      // happen to match a frozen revision with different bytes.
      if (head && !file.versionId && head.versionHash && head.versionHash === file.change?.after?.hash) continue;
      if (!primary(file) || (head && !file.versionId)) other.push(file);
      else if (head && file.versionId && Number.isSafeInteger(file.userMessageIndex) &&
          file.userMessageIndex < head.userMessageIndex) previous.push(file);
      else current.push(file);
    }
    return { current, previous, other };
  }
  function decorate(root, files, ref, snapshot = {}) {
    if (!root || !ref || !isSettled(snapshot)) return;
    const resolvedInstalls = new Set();
    files = filesOutsideInstallCards(root, files, ref, snapshot, resolvedInstalls);
    const summaryOnly = snapshot.delivery?.presentation === 'summary' || snapshot.deliveryPresentation === 'summary' ||
      snapshot.deliveryMode === 'git' || snapshot.cloudHandoff?.deliveryMode === 'git';
    if (!summaryOnly && !snapshot.cloudHandoff?.taskId) files = recoverNamedDeliveries(root, files);
    const { previous } = fileSections(files, snapshot);
    const older = new Set(previous);
    const withheld = new Set(files.filter(file => file.versionId && (file.failedTurn || file.workingNote))
      .map(file => file.versionId));
    // Keep non-primary rows as turn boundaries so a live file cannot take
    // the place of a hidden revision on an earlier message.
    files = files.map(file => older.has(file) || file.failedTurn || file.workingNote || withheld.has(file.duplicateOfVersion)
      ? { ...file, primary: false } : file);
    if (snapshot.localReplica === true && !snapshot.cloudHandoff?.taskId) {
      if (!summaryOnly) decorateHistoryFiles(root, files, ref, snapshot, resolvedInstalls);
      return;
    }
    const versions = files.filter(file => file.versionId);
    if (versions.length && !summaryOnly) {
      const active = [...root.querySelectorAll('.nmsg.ai')].filter(message =>
        message.dataset.deliveryCurrent !== 'false' && message.dataset.deliveryFinal !== 'false').at(-1);
      const activeTurn = active?.dataset.deliveryTurn;
      decorateHistoryFiles(root, versions.filter(file => file.turnId !== activeTurn), ref, snapshot, resolvedInstalls);
    }
    files = files.filter(file => !file.versionId);
    const cloudTaskId = String(snapshot.cloudHandoff?.taskId || '');
    const artifactUrl = artifactUrlFor(
      snapshot.artifactUrl || snapshot.cloudHandoff?.artifactUrl || snapshot.execution?.artifactUrl ||
      snapshot.previewUrl || snapshot.execution?.previewUrl || snapshot.execution?.serviceUrl,
      snapshot,
    );
    const used = new Set();
    const priorFiles = new Map();
    root.querySelectorAll('[data-delivery]').forEach(card => {
      const previous = groups.get(card.dataset.delivery);
      if (previous?.ref !== ref || previous.scope !== scope()) return;
      previous.files.forEach(file => priorFiles.set(key(file), { file, revision: previous.receiptRevision || previous.snapshot?.deliverySync?.revision }));
    });
    const alreadyDelivered = file => {
      const previous = priorFiles.get(key(file));
      if (!previous || String(previous.file.at || 0) !== String(file.at || 0) || Number(previous.file.size || 0) !== Number(file.size || 0)) return false;
      const receipt = snapshot.deliverySync;
      return !(receipt?.currentTurn !== false && receipt?.revision && receipt.revision !== previous.revision);
    };
    const messages = [...root.querySelectorAll('.nmsg.ai,[data-task-stream]')].filter(n => n.dataset.deliveryFinal !== 'false').reverse();
    for (const message of messages) {
      if (message.dataset.installOnly === 'true' && !resolvedInstalls.has(message)) {
        message.querySelectorAll('.ndelivery').forEach(card => card.remove());
        continue;
      }
      if (message.querySelector('.nacceptance-result')) continue;
      const published = cloudTaskId ? [] : publishedForReply(files, message);
      const versionsForReply = versions.filter(file => file.turnId === message.dataset.deliveryTurn);
      if (published.length) removeUnverifiedCards(message, published, ref, priorFiles);
      const existing = message.querySelector('.ndelivery');
      let inferredOriginals;
      if (message.dataset.deliveryArchiveIds && message.dataset.deliveryCurrent === 'true' && !message.dataset.deliveryRestored) {
        const ids = new Set(message.dataset.deliveryArchiveIds.split(' '));
        inferredOriginals = new Set(versions.filter(file => ids.has(key(file))).map(file => file.originalArtifactId));
      }
      if (existing && !existing.classList.contains('ndelivery-preview-only') && !inferredOriginals?.size) {
        joinPreviews(message, existing, groups.get(existing.dataset.delivery)); continue;
      }
      if (summaryOnly) { joinPreviews(message, existing); continue; }
      const taskId = cloudTaskId ? (message.dataset.outputTask || message.dataset.taskStream || cloudTaskId) : '';
      if (taskId !== cloudTaskId) { joinPreviews(message, existing); continue; }
      const mentioned = new Set([...message.querySelectorAll('[data-open-app],[data-output-image],[data-output-video]')]
        .map(n => n.dataset.openApp || n.dataset.outputImage || n.dataset.outputVideo).filter(Boolean));
      const latestForTask = message === messages.find(n => (n.dataset.outputTask || n.dataset.taskStream || cloudTaskId) === cloudTaskId);
      // Repository and commit links belong to the summary, not a website card.
      const currentTurn = message.dataset.deliveryCurrent !== 'false';
      if (cloudTaskId && latestForTask && currentTurn && !snapshot.codeDelivery && !/^https?:\/\/(?:github\.com|gitlab\.com|bitbucket\.org)(?:\/|$)/i.test(artifactUrl)) appendArtifactUrl(message, artifactUrl);
      const captured = f => (snapshot.deliverySync?.artifactVersions || []).some(v => v.id === key(f) && String(v.at || 0) === String(f.at || 0) && Number(v.size || 0) === Number(f.size || 0));
      const ownerRound = outputRound(message, snapshot);
      // Once the turn is archived, every action on its delivery card must
      // resolve the frozen bytes, even if a replacement has the same size and mtime.
      const frozenBusiness = versionsForReply.some(file => !file.processEvidence && file.primary !== false && file.role !== 'supporting');
      const candidates = published.length ? frozenBusiness ? versionsForReply : files.filter(file => matchesMaterializedReceipt(file, published))
        : versionsForReply.length ? versionsForReply : message.dataset.deliveryRestored ? [] : files;
      const available = groupFiles(candidates, taskId, ownerRound)
        .filter(f => !used.has(key(f)) && !inferredOriginals?.has(key(f)) && !alreadyDelivered(f) && (f.versionId ||
        (taskId && ownerRound > 0 && Number(f.round) === ownerRound) ||
        mentioned.has(key(f)) ||
        ((currentTurn && snapshot.deliverySync?.currentTurn !== false && (f.changedInTurn || captured(f)) && f.primary !== false && message === messages[0])) ||
        (cloudTaskId && currentTurn && latestForTask && ['output', 'supporting'].includes(f.role || 'output'))));
      if (!available.length || !available.some(f => f.primary !== false && f.role !== 'supporting')) {
        joinPreviews(message, message.querySelector('.ndelivery')); continue;
      }
      available.forEach(f => used.add(key(f)));
      const matchesReceipt = (message === messages[0] || snapshot.deliverySync?.currentTurn === false) &&
        snapshot.deliverySync?.artifactVersions?.length === available.length && available.every(captured);
      const revision = matchesReceipt && snapshot.deliverySync?.revision;
      const card = deliveryCard(root.ownerDocument, available, ref, snapshot, { taskId, current: message === messages[0], revision });
      message.appendChild(card);
      joinPreviews(message, card);
      if (existing?.classList.contains('ndelivery-preview-only')) existing.remove();
    }
  }
  function deliveryHeading(files, archive) {
    const first = files[0], count = files.length, amount = totalSize(files);
    const preview = archive ? 'data-delivery-archive' : 'data-open-app="' + esc(key(first)) + '"';
    return '<span class="ndelivery-icon">' + icon(archive && count > 1 ? { name: '成果包.zip' } : first) + '</span>' +
      '<div class="ndelivery-heading"><small>' + text.title + '</small>' +
      '<button type="button" ' + preview + ' title="' + text.preview + '"><b data-delivery-title data-user-content>' + esc(first.title || first.name || text.file) + '</b></button>' +
      '<div class="ndelivery-meta"><span data-delivery-format>' + (archive && count > 1 ? 'ZIP 成果包' : esc(first.name || text.file)) + '</span><span data-delivery-files-count>' + count + ' ' + text.files + '</span>' + (amount ? '<span>' + esc(size(amount)) + '</span>' : '') + '</div></div>';
  }
  function deliverySection(doc, content) {
    const card = doc.createElement('section');
    card.className = 'ndelivery'; card.setAttribute('aria-label', text.title);
    card.innerHTML = content;
    return card;
  }
  function deliveryCard(doc, available, ref, snapshot, { taskId = '', current = false, revision } = {}) {
    const id = jobKey(ref, available) + (revision ? ':' + revision : '');
    const old = groups.get(id);
    const rounds = [...new Set(available.map(file => Number(file.round) || 0))];
    const executionRefs = [...new Set(available.map(file => file.sourceRef || ''))];
    const selection = old?.selection || { round: rounds.length === 1 ? rounds[0] : 0,
      executionRef: executionRefs.length === 1 ? executionRefs[0] : '' };
    const group = { id, ref, files: available, selection, scope: scope(), taskId, snapshot, remote: Boolean(taskId), current, ...(old?.delivery ? { delivery: old.delivery } : {}) };
    groups.set(id, group);
    while (groups.size > 120) { const old = groups.keys().next().value; groups.delete(old); if (!jobs.get(old)?.busy) jobs.delete(old); }
    available.sort((a, b) => Number(b.primary !== false && b.role !== 'supporting') - Number(a.primary !== false && a.role !== 'supporting'));
    const first = available[0], count = available.length;
    const card = deliverySection(doc, '<header>' + deliveryHeading(available, count > 1 || /\.zip$/i.test(first.name || '')) +
      '<div class="ndelivery-actions">' + action('data-delivery-reveal', '打开所在位置', folderIcon) +
      action('data-delivery-archive', '打开压缩包', archiveIcon, count < 2 && !/\.zip$/i.test(first.name || '')) +
      action('data-delivery-retry', text.save, saveIcon) +
      action('data-delivery-local', '在本地继续', localIcon, !group.remote) +
      '</div></header>' +
      '<details class="ndelivery-files" open><summary data-delivery-count>' + count + ' ' + text.files + '</summary><div data-delivery-file-list></div></details>' +
      '<footer><span data-delivery-status role="status">' + text.preparing + '</span></footer>');
    card.dataset.delivery = id; card.dataset.chatNode = 'delivery:' + id;
    card.querySelector('[data-delivery-file-list]').replaceWith(fileList(doc, available, file => file, { bundle: count > 1 }));
    paint(card, group);
    return card;
  }
  function historyDeliveryTurns(snapshot, replies) {
    const history = snapshot.history || {}, messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    if (snapshot.historyRecovery?.incomplete) return [];
    const partial = history.truncated || history.messageStart > 0 ||
      (history.totalMessages != null && history.totalMessages !== messages.length);
    const owners = new Map(replies.map(reply => [reply.dataset.chatNode, reply]));
    const turns = [];
    const time = value => Number(value) || Date.parse(value || '') || 0;
    if (messages[0]?.role === 'assistant' && history.leadingUserSentAt) turns.push({ start: time(history.leadingUserSentAt) });
    for (const [index, message] of messages.entries()) {
      if (message?.role === 'user') {
        turns.push({ start: time(message.sentAt || message.timestamp) });
      } else if (message?.role === 'assistant' && turns.length) {
        const turn = turns.at(-1);
        turn.reply = message.done !== false && owners.get('message:' + index);
        turn.end = time(message.completedAt);
      }
    }
    // A clipped page cannot claim the whole index. Only hide a legacy file
    // from a known installation reply when its timestamp falls inside that turn.
    return partial ? turns.filter(turn => turn.reply?.dataset.installOnly === 'true' && turn.start > 0 && turn.end >= turn.start)
      .map(turn => ({ ...turn, bounded: true })) : turns;
  }
  function decorateHistoryFiles(root, files, ref, snapshot, resolvedInstalls) {
    const recorded = new Set(files.filter(file => file.versionId).map(file => file.originalArtifactId));
    const remaining = new Map(groupFiles(files.filter(file => file.versionId || !recorded.has(key(file))), '').filter(file => file.artifactId && !file.deleted &&
      file.primary === true && file.role !== 'supporting').map(file => [key(file), file]));
    const append = (owner, rows) => {
      const receipts = owner === root ? [] : publishedForReply(files, owner);
      if (receipts.length) rows = rows.filter(file => belongsToReply(file, owner, receipts));
      if (!rows.length) return;
      const doc = root.ownerDocument;
      const mount = (card, nodeKey = 'history-deliverables') => {
        if (owner === root) {
          card.dataset.chatNode = nodeKey;
          card.setAttribute('aria-label', tx('会话成果'));
        }
        owner.appendChild(card);
        if (owner !== root && card.dataset.delivery) joinPreviews(owner, card);
      };
      // One verified version is sufficient for its own title and file actions.
      // Bundles must still belong to a single recorded turn.
      const turn = owner !== root && owner.dataset.deliveryTurn;
      // Current-turn backup IDs were matched against the completed journal's
      // path and content hash. They share this delivery even before replay
      // attaches the native turn ID to their independent archive receipts.
      const backed = !snapshot.localReplica && owner !== root && owner.dataset.deliveryCurrent === 'true' && !owner.dataset.deliveryRestored
        ? new Set((owner.dataset.deliveryArchiveIds || '').split(' ')) : new Set();
      const frozen = rows.filter(file => file.versionId && (rows.length === 1 || turn && file.turnId === turn || backed.has(key(file))));
      if (frozen.length) {
        mount(deliveryCard(doc, frozen, ref, snapshot));
        rows = rows.filter(file => !frozen.includes(file));
        if (!rows.length) return;
      }
      // Independently archived versions retain their preview and export actions.
      // A shared filename or session does not establish a common delivery package.
      const separate = rows.filter(file => file.versionId);
      for (const file of separate) {
        const id = key(file);
        const card = deliverySection(doc, '<header>' + deliveryHeading([file], false) +
          '<div class="ndelivery-actions">' + action('data-delivery-export-version="' + esc(id) + '"', tx('导出'), exportIcon) + '</div></header>');
        card.dataset.historyFile = id;
        if (canPreviewFile(file)) card.dataset.previewFile = '';
        mount(card, 'history-file:' + id);
      }
      rows = rows.filter(file => !file.versionId);
      if (!rows.length) return;
      const card = deliverySection(doc, owner === root && rows.length > 1 ? '' : '<header>' + deliveryHeading(rows, false) + '</header>');
      if (rows.length === 1 && canPreviewFile(rows[0])) card.dataset.previewFile = '';
      if (rows.length > 1) {
        const details = doc.createElement('details'); details.open = true; details.className = 'ndelivery-files';
        const summary = doc.createElement('summary'); summary.textContent = tx(owner === root ? '会话成果' : text.title);
        details.append(summary, fileList(doc, rows, file => file)); card.append(details);
      }
      mount(card);
    };
    const replies = [...root.querySelectorAll('.nmsg.ai,[data-task-stream]')].filter(reply =>
      reply.dataset.deliveryFinal !== 'false' && !reply.querySelector('.nacceptance-result')).reverse();
    for (const reply of replies) {
      const receipts = publishedForReply(files, reply);
      if (receipts.length) removeUnverifiedCards(reply, receipts, ref);
    }
    const rowsByReply = new Map(replies.map(reply => [reply, []]));
    for (const reply of replies) {
      const legacy = new Set((reply.dataset.deliveryArchiveIds || '').split(' '));
      for (const [id, file] of remaining) {
        if (file.versionId && (reply.dataset.deliveryTurn === file.turnId || legacy.has(id))) {
          rowsByReply.get(reply).push(file);
          remaining.delete(id);
        }
      }
      for (const node of reply.querySelectorAll('[data-open-app],[data-output-image],[data-output-video]')) {
        const id = node.dataset.openApp || node.dataset.outputImage || node.dataset.outputVideo;
        if (remaining.has(id) && !remaining.get(id).versionId) { rowsByReply.get(reply).push(remaining.get(id)); remaining.delete(id); }
      }
    }
    // A complete single-turn transcript owns the session's verified outputs.
    // In longer histories, only a bounded turn can claim an unmentioned file.
    const turns = historyDeliveryTurns(snapshot, replies);
    for (const [id, file] of remaining) {
      if (file.versionId) continue;
      const at = Number(file.at);
      const owners = turns.length === 1 && !turns[0].bounded ? turns : turns.filter((turn, index) => {
        const next = turns[index + 1]?.start;
        return turn.start > 0 && at >= turn.start && (turn.end > 0 || next > 0) &&
          (!turn.end || at <= turn.end) && (!next || at < next);
      });
      if (owners.length === 1 && owners[0].reply) {
        rowsByReply.get(owners[0].reply).push(file);
        remaining.delete(id);
      }
    }
    const groupsWithFiles = [...rowsByReply].filter(([reply, rows]) => rows.length &&
      (reply.dataset.installOnly !== 'true' || resolvedInstalls.has(reply)));
    if (remaining.size && groupsWithFiles.length === 1) {
      const [reply, rows] = groupsWithFiles[0];
      // A legacy install result can name only part of its export set. Keep
      // the whole index at session scope when the remaining owners are unknown.
      if (reply.querySelector('.nplugin-draft') || rows.some(file => file.pluginDraft)) {
        append(root, [...rows, ...remaining.values()]);
        return;
      }
    }
    for (const [reply, rows] of groupsWithFiles) append(reply, rows);
    append(root, [...remaining.values()]);
  }
  function canPreviewFile(file) {
    const kind = global.ChatTools?.previewKind?.(file);
    return Boolean(kind && kind !== 'external');
  }
  function paint(card, group) {
    const job = jobs.get(group.id), result = job?.delivery || group.delivery;
    const status = card.querySelector('[data-delivery-status]');
    if (status) status.textContent = job?.localError
      ? job.localError + (job.localUnavailable && result ? ' · ' + tx('已保存到资料库，点击查看') : '')
      : job?.error ? (text.title + ' · ' + text.retry + ' · ') + job.error
      : result ? (result.storage === 'local' || !group.remote ? text.localSaved : text.savedCrossDevice)
      : job?.busy ? (group.remote ? text.collecting : text.preparing) : (group.remote ? text.collecting : text.localFiles);
    if (status && job?.error && !job.localError) {
      // Keep complete UI phrases in separate nodes so locale changes can
      // translate and restore them without rewriting user-supplied details.
      status.replaceChildren(...[text.title, ' · ', text.retry, ' · ', job.error]
        .map(value => document.createTextNode(value)));
    }
    const retry = card.querySelector('[data-delivery-retry]');
    card.classList.toggle('has-error', Boolean(job?.localError || job?.error));
    card.classList.toggle('is-busy', Boolean(job?.busy));
    if (retry) {
      retry.hidden = false;
      retry.disabled = Boolean(job?.busy);
      retry.classList.toggle('is-saved', Boolean(result));
      const label = result ? '已保存到资料库' : job?.busy ? '正在保存到资料库…' : job?.error ? '重试保存' : text.save;
      retry.innerHTML = (result ? savedIcon : saveIcon) + '<span class="ndelivery-action-label">' + esc(tx(label)) + '</span>';
      retry.title = tx(result ? '已保存到资料库，点击查看' : label); retry.setAttribute('aria-label', retry.title);
      retry.setAttribute('aria-busy', String(Boolean(job?.busy)));
    }
    const rows = result?.files || job?.manifest?.files || group.package?.files;
    const count = rows?.length || group.files.length;
    card.classList.toggle('ndelivery-package', count > 1);
    const archive = card.querySelector('.ndelivery-actions [data-delivery-archive]');
    if (archive) archive.hidden = count < 2 && !/\.zip$/i.test(group.files[0]?.name || '');
    const format = card.querySelector('[data-delivery-format]');
    if (format) format.textContent = count > 1 ? 'ZIP 成果包' : (group.files[0]?.name || text.file);
    const title = card.querySelector('[data-delivery-title]');
    const primary = group.files.filter(file => file.primary !== false && file.role !== 'supporting');
    const website = primary.length === 1 && primary[0].kind === 'website' ? primary[0] : null;
    if (website || count === 1 && group.files.length === 1 && canPreviewFile(group.files[0])) card.dataset.previewFile = '';
    else delete card.dataset.previewFile;
    // CSS/JS dependencies enlarge the package, not the number of website results.
    if (title && count > 1) {
      title.textContent = (String(website?.title || '').trim() || result?.title || job?.manifest?.title || group.package?.title || '成果包').replace(/\.zip$/i, '') + '.zip';
      const button = title.parentElement;
      if (website) {
        button.removeAttribute('data-delivery-archive');
        button.setAttribute('data-open-app', key(website));
        button.title = text.openWeb;
      } else {
        button.removeAttribute('data-open-app');
        button.setAttribute('data-delivery-archive', '');
        button.title = '打开压缩包';
      }
      const mark = card.querySelector('.ndelivery-icon');
      const nativeIcon = mark?.querySelector('[data-native-file-icon]');
      if (nativeIcon && nativeIcon.dataset.nativeFileIcon !== 'zip') {
        nativeIcon.dataset.nativeFileIcon = 'zip';
        const image = nativeIcon.querySelector('img'), fallback = nativeIcon.querySelector('.library-file-fallback');
        if (image) { image.hidden = true; image.removeAttribute('src'); }
        if (fallback) fallback.hidden = false;
        global.SoduWorkLibraryFileIcons?.hydrate?.(mark);
      } else if (!nativeIcon) {
        const label = mark?.querySelector('.ndelivery-extension');
        if (label) label.textContent = 'ZIP';
      }
    }
    card.querySelector('[data-delivery-files-count]')?.replaceChildren(document.createTextNode(count + ' ' + text.files));
    const details = card.querySelector('.ndelivery-files');
    details.hidden = count === 1;
    if (rows?.length > 1) {
      card.querySelector('[data-delivery-count]').textContent = rows.length + ' ' + text.files + ' · ' + text.structure;
      const previous = details.querySelector('[data-delivery-file-list]');
      const next = fileList(card.ownerDocument, rows, row => group.files.find(f => (f.relative || f.name) === row.path), { bundle: true });
      if (previous.isEqualNode(next)) return;
      const focused = card.ownerDocument.activeElement;
      const id = previous.contains(focused) && focused.dataset.openApp;
      const target = id && next.querySelector('[data-open-app="' + CSS.escape(id) + '"]');
      previous.replaceWith(next);
      if (target && target.checkVisibility({ checkVisibilityCSS: true }) && card.ownerDocument.activeElement === card.ownerDocument.body) {
        target.focus({ preventScroll: true });
      }
    }
  }
  function repaint(group) {
    if (group.scope !== scope()) return;
    global.document?.querySelectorAll('[data-delivery]').forEach(card => { if (card.dataset.delivery === group.id) paint(card, group); });
  }
  async function sync(group, api) {
    let job = jobs.get(group.id);
    if (job?.busy || job?.delivery || group.scope !== scope()) return;
    job = Object.assign(job || {}, { busy: true, error: '', manual: true }); jobs.set(group.id, job); repaint(group);
    try {
      let result;
      if (group.taskId) result = await global.SoduWorkAPI.saveTaskLibraryDelivery(group.taskId, { ...group.selection });
      else {
        const payload = await api.prepareDelivery(group.ref, group.files.map(key));
        if (!payload?.ok) throw Error(payload?.reason || '\u6210\u679c\u6587\u4ef6\u5c1a\u672a\u51c6\u5907\u597d');
        if (group.scope !== scope()) return;
        job.manifest = payload.manifest; repaint(group);
        if (!global.SoduWorkAPI?.saveLibraryDelivery) throw Error('请更新客户端后重试保存');
        result = await global.SoduWorkAPI.saveLibraryDelivery(payload);
      }
      if (group.scope !== scope()) return;
      if (!result?.ok || !result.delivery?.id) throw Error(result?.error || result?.reason || '\u6210\u679c\u96c6\u540c\u6b65\u5931\u8d25');
      job.delivery = group.delivery = result.delivery;
      if (group.taskId && result.manifest?.id && result.manifest.revision) {
        const current = groups.get(group.id);
        if (current?.scope === group.scope) current.selection = { ...group.selection,
          deliveryId: result.manifest.id, revision: result.manifest.revision };
      }
      announceLibraryChange({ itemId: result.delivery.id });
    } catch (error) {
      job.error = /Failed to fetch|NetworkError|fetch failed/i.test(error.message || '') ? '\u7f51\u7edc\u6682\u65f6\u4e0d\u53ef\u7528' : error.message || '\u6210\u679c\u96c6\u540c\u6b65\u5931\u8d25';
    } finally { job.busy = false; repaint(group); }
  }
  function hydrateRemoteStatus(group) {
    if (!group.taskId || group.statusRequested || group.delivery || typeof global.SoduWorkAPI?.getTaskLibraryDeliveryStatus !== 'function') return;
    group.statusRequested = true;
    Promise.resolve(global.SoduWorkAPI.getTaskLibraryDeliveryStatus(group.taskId, { ...group.selection })).then(result => {
      if (group.scope !== scope() || groups.get(group.id) !== group || jobs.get(group.id)?.manual) return;
      if (result?.delivery) group.delivery = result.delivery;
      // Server package revisions must never guard a materialized local ZIP.
      if (result?.manifest) {
        group.package = result.manifest;
        group.selection = { ...group.selection, deliveryId: result.manifest.id, revision: result.manifest.revision };
      }
      repaint(group);
    }).catch(() => { /* A legacy task may not have a delivery yet; the normal sync path handles it. */ });
  }
  async function hydrateLocalStatus(group, manifest) {
    // A read-only receipt lookup must not hold up metadata inspection for other
    // cards, or restore stale account data after the scope was cleared.
    const job = jobs.get(group.id);
    if (!job || job.manual || job.receiptLookup?.revision === manifest?.revision || !manifest?.sessionId || !manifest.revision ||
        typeof global.SoduWorkAPI?.getLibraryDeliveryStatus !== 'function') return;
    const lookup = { revision: manifest.revision };
    job.receiptLookup = lookup;
    try {
      const response = await global.SoduWorkAPI.getLibraryDeliveryStatus(manifest);
      const current = groups.get(group.id), state = jobs.get(group.id);
      // Rendering the same revision may replace its card while the library is reading.
      if (group.scope !== scope() || !current || state?.receiptLookup !== lookup || state.manual ||
          state.manifest?.revision !== manifest.revision) return;
      const saved = response?.delivery;
      if (saved && (saved.sessionId !== manifest.sessionId || saved.revision !== manifest.revision)) return;
      if (saved) {
        state.delivery = current.delivery = saved; repaint(current);
      }
    } catch {
      const state = jobs.get(group.id);
      if (state?.receiptLookup === lookup) delete state.receiptLookup;
    }
  }
  function inspect(group, api) {
    if (!api?.inspectDelivery || group.inspectRequested || group.delivery || jobs.get(group.id)?.manifest ||
        group.files.some(f => f.taskId || !f.artifactId) || ['streaming', 'running', 'queued'].includes(group.snapshot?.status)) return;
    group.inspectRequested = true;
    inspectTail = inspectTail.then(async () => {
      if (group.scope !== scope()) return;
      const metadata = await api.inspectDelivery(group.ref, group.files.map(key));
      if (group.scope !== scope() || !metadata?.ok) return;
      const job = jobs.get(group.id) || {}; jobs.set(group.id, job);
      job.manifest = metadata.manifest; job.filename = metadata.filename; repaint(group);
      void hydrateLocalStatus(group, metadata.manifest);
    }).catch(() => { /* Current files remain available through the local actions. */ });
  }
  function hydrate(root, { api, ref, snapshot }) {
    global.SoduWorkLibraryFileIcons?.hydrate?.(root);
    root.querySelectorAll('[data-delivery]').forEach(card => {
      const group = groups.get(card.dataset.delivery);
      if (!group || group.ref !== ref || group.scope !== scope()) return;
      const saved = snapshot?.deliverySync;
      const receiptRevision = group.receiptRevision || group.snapshot?.deliverySync?.revision;
      if (!group.taskId && (!receiptRevision || receiptRevision === saved?.revision) && (group.current || saved?.currentTurn === false) && saved?.artifactVersions?.length === group.files.length && group.files.every(f => saved.artifactVersions.some(v => v.id === key(f) && String(v.at || 0) === String(f.at || 0) && Number(v.size || 0) === Number(f.size || 0)))) {
        const current = jobs.get(group.id);
        if (!current?.manual) {
          // A local index contains no save receipt. It must not erase a real
          // receipt obtained by the read-only library lookup on the next render.
          const delivery = saved.delivery || current?.delivery || group.delivery;
          jobs.set(group.id, { ...current, busy: !delivery && saved.state === 'saving', delivery,
            error: !delivery && saved.state === 'failed' ? saved.error : '', managed: true,
            manifest: saved.manifest || current?.manifest, filename: saved.filename || current?.filename });
          group.delivery = delivery;
        }
        if (saved.revision) group.receiptRevision = saved.revision;
      }
      hydrateRemoteStatus(group);
      if (isSettled(snapshot)) {
        const state = jobs.get(group.id);
        if (!group.taskId && state?.manifest && !state.delivery) void hydrateLocalStatus(group, state.manifest);
        else inspect(group, api);
      }
      paint(card, group);
      // Hydration is read-only. Save only through the explicit icon action.
    });
  }
  function localContinuation(ref) {
    if (!ref) return '';
    let id = '';
    global.document?.querySelectorAll('[data-delivery]').forEach(card => {
      const group = groups.get(card.dataset.delivery), button = card.querySelector('[data-delivery-local]');
      if (group?.ref === ref && group.scope === scope() && group.remote && group.files.length &&
          button && !button.disabled && !button.hidden && card.getClientRects().length) id = group.id;
    });
    return id;
  }
  function continueLocal(ref, id, api) {
    const existing = localJobs.get(id);
    if (existing?.ref === ref) return existing.promise;
    const promise = prepareLocal(ref, id, api), job = { ref, promise };
    localJobs.set(id, job);
    void promise.finally(() => { if (localJobs.get(id) === job) localJobs.delete(id); }).catch(() => {});
    return promise;
  }
  async function prepareLocal(ref, id, api) {
    const group = groups.get(id);
    const check = () => {
      if (!group || groups.get(id) !== group || group.ref !== ref || group.scope !== scope() || !group.remote ||
          (global.NativeChat?.sessionInfo && global.NativeChat.sessionInfo()?.ref !== ref)) throw Error('会话或成果已变化，请重新打开成果');
      if (global.NativeChat?.isBusy?.()) throw Error('请等待本轮云端执行结束，再带成果回到本机');
    };
    check();
    if (!api?.continueLocalDelivery || !global.WorkspaceHost?.open) throw Error('本地会话暂时不可用，请重新打开客户端');
    await materialize(group, api);
    check();
    const ids = group.files.map(f => f.artifactId).filter(Boolean);
    if (!ids.length) throw Error('成果文件尚未准备好，请重新打开成果');
    const result = await api.continueLocalDelivery(ref, ids);
    check();
    if (!result?.ok) throw Error(result?.reason || '无法准备本地成果');
    const opened = await global.WorkspaceHost.open('create', { newSession: true, tab: 'chat', source: 'cloud-result', fileOpen: result });
    if (!opened) throw Error('本地会话未能打开，请重试');
    return true;
  }
  async function handle(node, api, ref) {
    const save = node.closest('[data-delivery-export-version]');
    if (save) {
      if (save.disabled) return true;
      save.disabled = true;
      try {
        const result = await api.saveDelivery(ref, [save.dataset.deliveryExportVersion]);
        if (!result?.ok && !result?.canceled) throw Error(result?.reason || tx('保存失败'));
      } catch (error) { global.petSay?.(error.message); }
      finally { save.disabled = false; }
      return true;
    }
    const external = node.closest('[data-cloud-artifact-url]');
    if (external) {
      const url = String(external.dataset.url || external.dataset.cloudArtifactUrl || '').trim();
      if (!/^https?:\/\//i.test(url)) { global.petSay?.('成果地址无效，请刷新后重试'); return true; }
      try {
        const result = await (global.ChatWorkbench?.openLink?.(url) || global.soduWorkAPI?.openExternal?.(url));
        if (result?.ok === false) throw Error(result.reason || '无法打开在线成果');
      } catch (error) { global.petSay?.(error.message || '无法打开在线成果'); }
      return true;
    }
    const card = node.closest('[data-delivery]'), group = card && groups.get(card.dataset.delivery);
    if (!group || (ref && group.ref !== ref) || group.scope !== scope()) return false;
    if (node.closest('[data-delivery-local]')) {
      const button = node.closest('[data-delivery-local]');
      if (button.disabled) return true;
      button.disabled = true;
      try {
        await continueLocal(group.ref, group.id, api);
      } catch (error) { if (group.scope === scope()) global.petSay?.(error.message || '无法在本地继续'); }
      finally { button.disabled = false; }
      return true;
    }
    if (node.closest('[data-delivery-continue]')) {
      const info = global.NativeChat?.sessionInfo?.();
      if (info && info.ref !== group.ref) {
        global.petSay?.('会话已变化，请在对应会话中继续'); return true;
      }
      // A selector list chooses document order. The hidden home composer can
      // precede this chat, so focus the input owned by the clicked result.
      const input = card.closest('.nchat')?.querySelector('#nchatInput') || global.document?.getElementById('nchatInput');
      const visible = input && (typeof input.checkVisibility === 'function'
        ? input.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : input.getClientRects?.().length > 0);
      if (visible && !input.disabled && !input.hidden) {
        input.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        input.focus({ preventScroll: true });
      } else if (!input && typeof global.NativeChat?.focusComposer === 'function') global.NativeChat.focusComposer(group.ref);
      else { global.petSay?.('请打开这份成果所属的会话后继续'); return true; }
      if (group.remote) global.dispatchEvent?.(new CustomEvent('soduwork-cloud-delivery-continue', { detail: { taskId: group.taskId, ref: group.ref } }));
      return true;
    }
    if (node.closest('[data-delivery-retry]')) {
      const delivery = jobs.get(group.id)?.delivery || group.delivery;
      if (delivery) {
        try {
          if (!global.LibraryTransfer?.openSavedItem) throw Error(tx('暂时无法打开资料库，请稍后重试'));
          await global.LibraryTransfer.openSavedItem(delivery, { remote: true });
        } catch (error) { if (group.scope === scope()) global.petSay?.(error.message); }
      } else await sync(group, api);
      return true;
    }
    if (node.closest('[data-delivery-reveal],[data-delivery-archive]')) {
      const job = jobs.get(group.id) || {}; jobs.set(group.id, job);
      if (job.opening) return true;
      job.opening = true; job.localError = ''; job.localUnavailable = false; repaint(group);
      try {
        const action = node.closest('[data-delivery-archive]') ? api?.openDeliveryArchive : api?.openLocalDelivery;
        if (!action) throw Error('请重新打开客户端后操作成果');
        await materialize(group, api);
        if (group.scope !== scope()) return true;
        // Cloud receipts identify the server collection. Inspect its verified
        // local projection before applying a local package revision guard.
        if (!job.manifest && (!group.delivery || group.remote) && api.inspectDelivery) {
          const metadata = await api.inspectDelivery(group.ref, group.files.map(key));
          if (group.scope !== scope()) return true;
          if (!metadata?.ok) throw Error(metadata?.reason || '成果文件尚未准备好');
          job.manifest = metadata.manifest; job.filename = metadata.filename;
        }
        const manifest = job.manifest || group.delivery;
        const revision = job.manifest?.revision || (!group.remote ? group.delivery?.revision : undefined);
        const result = await action(group.ref, group.files.map(f => f.artifactId).filter(Boolean), {
          bundle: (manifest?.files?.length || group.files.length) > 1 || /\.zip$/i.test(group.files[0]?.name || ''),
          ...(revision ? { revision } : {}),
        });
        if (group.scope !== scope()) return true;
        if (result?.ok !== true && !result?.canceled) { job.localUnavailable = result?.code === 'DELIVERY_LOCAL_UNAVAILABLE'; throw Error(result?.reason || '\u65e0\u6cd5\u6253\u5f00\u672c\u673a\u6210\u679c'); }
      } catch (error) { if (group.scope === scope()) job.localError = error.message || '\u65e0\u6cd5\u6253\u5f00\u672c\u673a\u6210\u679c'; }
      finally { job.opening = false; repaint(group); }
      return true;
    }
    return false;
  }
  async function materialize(group, api) {
    const pending = group.files.find(file => file.cloudPending);
    if (!pending) {
      if (group.files.some(file => file.taskId)) throw Error('这份云端成果尚未保存到本机，请重新打开会话后再试');
      return;
    }
    if (!api?.cloud?.materialize) throw Error('请重新打开会话后再试');
    // One request captures the whole task. Repeating it per file rehashes the
    // entire collection N times and can make large deliveries feel frozen.
    const result = await api.cloud.materialize(group.ref, { taskId: pending.taskId, attachmentId: pending.attachmentId });
    if (group.scope !== scope()) return;
    if (!result?.ok) throw Error(result?.reason || '云端成果保存失败，请重试');
    const byId = new Map((result.artifacts || [result.artifact]).filter(Boolean).map(file => [file.remoteAttachmentId, file]));
    group.files = group.files.map(file => {
      if (!file.cloudPending) return file;
      const local = byId.get(file.attachmentId);
      if (!local?.artifactId || local.cloudTaskId !== pending.taskId) throw Error('成果文件已更新，请重新打开会话');
      const merged = { ...file, ...local, remoteMaterialized: true };
      delete merged.taskId; delete merged.attachmentId; delete merged.cloudPending;
      return merged;
    });
  }
  global.addEventListener?.('soduwork-data-scope-changed', () => { groups.clear(); jobs.clear(); localJobs.clear(); completed.clear(); });
  function settled(ref) { completed.add(ref); if (completed.size > 120) completed.delete(completed.values().next().value); }
  function deliverySelection(card) {
    const group = groups.get(card?.dataset?.delivery);
    return group && group.scope === scope() ? { ...group.selection } : null;
  }
  global.ChatDeliveries = { decorate, fileSections, hydrate, handle, settled, isSettled, outputRound, deliverySelection, localContinuation, continueLocal, _groupFiles: groupFiles, _artifactUrlFor: artifactUrlFor };
})(typeof window !== 'undefined' ? window : globalThis);
