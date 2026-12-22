/* A UI bookmark into the runtime transcript. Loading history never sends a turn. */
(function (global) {
  'use strict';
  // Cache only the message-page projection authorized by a fresh preview. A workspace
  // bookmark is small and useful even after every page for that conversation expires.
  function createPageCache({ budget = 32 * 1024 * 1024, ttl = 10 * 60 * 1000 } = {}) {
    const chats = new Map(), bookmarks = new Map();
    let active = '', bytes = 0, timer = null;
    function drop(key) {
      const row = chats.get(key);
      if (row) { bytes -= row.bytes; chats.delete(key); }
    }
    function expire() {
      global.clearTimeout?.(timer); timer = null;
      let next = Infinity;
      for (const [key, row] of chats) {
        if (key === active) continue;
        if (row.expires <= Date.now()) drop(key);
        else next = Math.min(next, row.expires);
      }
      if (Number.isFinite(next)) timer = global.setTimeout?.(expire, Math.max(1, next - Date.now()));
    }
    function clear(key) {
      if (key) {
        drop(key); bookmarks.delete(key);
        if (active === key) active = '';
      } else {
        chats.clear(); bookmarks.clear(); active = ''; bytes = 0;
      }
      expire();
    }
    function leave(key, reading) {
      if (!key || key !== active) return;
      bookmarks.delete(key);
      if (reading && !reading.follow) {
        bookmarks.set(key, reading);
        if (bookmarks.size > 64) bookmarks.delete(bookmarks.keys().next().value);
      }
      const row = chats.get(key);
      if (row) row.expires = Date.now() + ttl;
      active = '';
      while (chats.size > 4) drop(chats.keys().next().value);
      expire();
    }
    function enter(key, revision) {
      if (active && active !== key) leave(active, bookmarks.get(active));
      expire();
      active = key;
      const row = chats.get(key);
      if (!revision || row?.revision !== revision) drop(key);
      else if (row) { chats.delete(key); chats.set(key, row); }
      return bookmarks.get(key);
    }
    function save(key, revision, snap) {
      if (!key || key !== active || !revision || snap.history?.pageRevision !== revision) return;
      const { history, messages, tools, turnMetrics } = snap;
      if (!Array.isArray(history.messageIndices) || !(history.messageEnd > history.messageStart)) return;
      // Estimate retained JS data conservatively from the bounded IPC payload. No
      // traversal of older pages, nor serialization of the chat, on navigation.
      const page = { history, messages, tools, turnMetrics };
      const size = 512 + (Number.isSafeInteger(history.pageBytes) && history.pageBytes > 0
        ? 4 * history.pageBytes : 2 * JSON.stringify(page).length);
      if (size > budget) return;
      let row = chats.get(key);
      if (!row || row.revision !== revision) {
        drop(key); chats.set(key, row = { revision, bytes: 0, pages: new Map() });
      }
      const end = history.messageEnd, previous = row.pages.get(end);
      if (previous) { row.bytes -= previous.size; bytes -= previous.size; row.pages.delete(end); }
      row.pages.set(end, { page, size }); row.bytes += size; bytes += size;
      while (bytes > budget || row.pages.size > 128) {
        const oldest = chats.keys().next().value;
        if (row.pages.size <= 128 && oldest !== key) { drop(oldest); continue; }
        const first = row.pages.keys().next().value, removed = row.pages.get(first).size;
        row.pages.delete(first); row.bytes -= removed; bytes -= removed;
      }
    }
    function find(key, revision, predicate) {
      const row = chats.get(key);
      if (!key || key !== active || !revision || row?.revision !== revision) return null;
      for (const [end, entry] of row.pages) {
        if (!predicate(entry.page.history)) continue;
        row.pages.delete(end); row.pages.set(end, entry); return entry.page;
      }
      return null;
    }
    return { enter, leave, save, find, clear };
  }
  function create(ctx) {
    const cache = createPageCache();
    let archive, tail, boundary, gap, gapStart, observeGap, binding, pageGeneration = 0;
    const publicationOwners = new Map();
    const pageMedia = new WeakMap();
    const pageBindings = new WeakMap();
    let outputIndex, published = new Map();
    function refreshPublished() {
      if (outputIndex === ctx._outs) return;
      outputIndex = ctx._outs;
      const previous = published;
      published = new Map();
      const snap = ctx._snap || {};
      if (!snap.cloudHandoff?.taskId && snap.delivery?.presentation !== 'summary' &&
          snap.deliveryPresentation !== 'summary' && snap.deliveryMode !== 'git') {
        for (const file of outputIndex || []) {
          if (!file.taskId || !file.publishedTurnId || file.processEvidence || file.primary === false) continue;
          if (!published.has(file.publishedTurnId)) published.set(file.publishedTurnId, []);
          published.get(file.publishedTurnId).push(file);
        }
      }
      for (const page of archive?.children || []) pageMedia.get(page)?.();
      // Revisit only mounted owners of changed/removed receipts. The page
      // index contains DOM references and never performs another Hub lookup.
      for (const turn of new Set([...previous.keys(), ...published.keys()])) {
        const row = publicationOwners.get(turn);
        if (row) global.LibraryTransfer?.renderPublishedReply(row, published.get(turn) || [], ctx._ref, turn);
      }
    }
    function removeGap() {
      observeGap?.disconnect(); observeGap = null;
      gap?.remove(); gap = null;
    }
    function closeEarlier() {
      removeGap(); archive?.remove(); archive = tail = null;
      publicationOwners.clear(); published.clear(); outputIndex = undefined;
    }
    const keyFor = (id, scope) => id && scope ? JSON.stringify([scope, id]) : '';
    const key = () => binding && binding.ref === ctx._ref && binding.epoch === ctx._draftScopeEpoch ? binding.key : '';
    const revisionOf = snap => snap?.localReplica === true && typeof snap.history?.pageRevision === 'string'
      ? snap.history.pageRevision : '';
    function mergeDevicePageSnapshot(previous, next) {
      if (!previous?.devicePage || !next) return next;
      const merged = { ...next, devicePage: true };
      for (const key of ['adapterId', 'displayName', 'modelSelection', 'previewAccessMode']) {
        if (Object.hasOwn(previous, key)) merged[key] = previous[key];
      }
      if (previous.historyRecovery && !next.historyRecovery) merged.historyRecovery = previous.historyRecovery;
      return merged;
    }
    const revision = () => binding?.stale ? '' : revisionOf(ctx._snap);
    function clear(id, scope) {
      const target = keyFor(id, scope);
      if (id && !target) return;
      if (!target || target === binding?.key) { pageGeneration++; closeEarlier(); binding = null; }
      cache.clear(target);
    }
    global.addEventListener?.('soduwork-data-scope-changed', () => clear());
    function leave(id, scope) {
      const target = keyFor(id, scope);
      if (!target || target !== key()) return;
      cache.leave(target, scrollOf()?.__soduworkScrollFollow?.follow ? null : capture());
      binding = null;
    }
    function bind(id, scope) {
      const target = keyFor(id, scope);
      if (!target || !ctx._ref) return null;
      if (binding && binding.ref !== ctx._ref) { closeEarlier(); pageGeneration++; }
      binding = { key: target, ref: ctx._ref, epoch: ctx._draftScopeEpoch, revision: revisionOf(ctx._snap) };
      return cache.enter(target, revision());
    }
    async function resume(id, scope, isCurrent = () => true) {
      const reading = bind(id, scope);
      return reading && isCurrent() ? restore(reading, isCurrent, true) : false;
    }
    function rememberExpandedPage(snap) { cache.save(key(), revision(), snap); }
    const tr = value => global.SoduWorkI18n?.translateText?.(value) || value;
    function pageMessages(snap, start, end, nextIsUser = false, expandedTools = new Set()) {
      refreshPublished();
      const history = snap.history;
      const fragment = document.createDocumentFragment();
      const pageContext = Object.create(ctx, {
        _snap: { value: snap }, _mount: { value: () => pageHost }, _openTool: { value: expandedTools },
      });
      let pageHost;
      const summaries = global.ChatTurnSummary.create(pageContext);
      const agents = global.AgentBrand?.transcript({ turnScoped: true });
      const tools = global.ChatTools?.displayTools?.(snap) || snap.tools || [];
      const last = history.messageIndices.at(-1);
      const endsTurn = history.nextIsUser || (nextIsUser && end === history.messageEnd) || snap.turnMetrics?.some(turn => turn.toMessage === last);
      const finals = ctx._finalReplyIndexes(snap.messages, tools, endsTurn);
      const turns = summaries.prepare(snap, finals), shownTurns = new Set();
      const byMessage = new Map(), seenTools = [];
      const inRange = tools.filter(tool => history.messageIndices[tool.after] >= start && history.messageIndices[tool.after] < end);
      const reviewCards = ctx._historyReviewCards(snap);
      const workCards = ctx._workCards?.timeline?.(snap.messages, 0, snap) || [];
      const localBoundary = absolute => {
        const index = history.messageIndices.findIndex(owner => owner >= absolute);
        return index < 0 ? snap.messages.length : index;
      };
      const timeline = ctx._commandTimeline?.(snap, inRange, {
        start: localBoundary(start), end: localBoundary(end), historicalPage: true,
        boundaries: new Set([...reviewCards, ...workCards].map(card => card.index)),
      }) || { tools: global.ChatTools.groupConsecutiveCommands(inRange, snap.messages), folded: new Set() };
      for (const tool of timeline.tools) {
        if (!byMessage.has(tool.after)) byMessage.set(tool.after, []);
        byMessage.get(tool.after).push(tool);
      }
      const bodies = [], owners = new Map(), renderedMessages = new WeakMap();
      let submission = history.leadingUserSubmissionId || '', turnPlugins;
      for (const [index, message] of snap.messages.entries()) {
        if (message.role === 'user') { submission = message.submissionId || ''; turnPlugins = message.plugins || []; }
        const absolute = history.messageIndices[index];
        if (absolute < start || absolute >= end) continue;
        const row = document.createElement('div');
        row.dataset.historyIndex = absolute;
        fragment.append(row);
        const turn = turns.get(index), user = message.role === 'user';
        const anchor = 'message:' + index, prefix = [];
        if (turn && !shownTurns.has(turn.key)) {
          shownTurns.add(turn.key);
          prefix.push(summaries.html(turn, ''));
        }
        if (user) agents?.breakRun?.();
        agents?.before(prefix, user ? null : message.sourceAgent, anchor, !user);
        const source = ctx._historyMessageHtml(snap, index, finals.has(index) && !turn?.outcome,
          turn?.lastToolBlock ?? -1, turnPlugins, timeline.folded.has(index));
        bodies.push(source);
        owners.set(index, row);
        row.append(global.ChatDomPatch.htmlFragment(prefix.join('')));
        const suffix = [];
        (agents ? agents.appendTools.bind(null, global.ChatTools.appendTimeline) : global.ChatTools.appendTimeline)(
          suffix, byMessage.get(index) || [], seenTools, anchor, false, ctx._toolHtml, ctx._openToolGroup);
        if (suffix.length) row.append(global.ChatDomPatch.htmlFragment(suffix.join('')));
        const next = snap.messages[index + 1];
        if (submission && !user && (next ? next.role === 'user' : endsTurn)) {
          row.dataset.historyPublishedTurn = submission;
        }
        for (const card of reviewCards) {
          if (card.index === index + 1) row.append(global.ChatDomPatch.htmlFragment(card.html));
          else if (!index && !absolute && !card.index) row.prepend(global.ChatDomPatch.htmlFragment(card.html));
        }
      }
      // Decorate a whole page at once so a gallery and a published file keep
      // their original turn even when the page starts midway through it.
      const raw = bodies.join('');
      const display = { ...snap, localReplica: true, status: 'idle' };
      const paint = () => {
        const html = global.ChatOutputLinks?.decorate(raw, ctx._outs || [], ctx._ref,
          { ...display, replyFiles: ctx._replyFiles }) ?? raw;
        const nodes = Array.from(global.ChatDomPatch.htmlFragment(html).children);
        let n = 0;
        for (const row of owners.values()) {
          const message = nodes[n++];
          if (!message || !row.parentNode) continue;
          const old = renderedMessages.get(row);
          if (old) global.ChatDomPatch.patchContent(old, message);
          else {
            renderedMessages.set(row, message);
            const following = message.classList.contains('user') ? row.firstElementChild : Array.from(row.children).find(node =>
              /^(?:tools|process):/.test(node.dataset.chatNode || '') || node.classList.contains('nchat-task-confirmation'));
            row.insertBefore(message, following || null);
          }
          if (row.dataset.historyPublishedTurn) {
            const target = old || message, turn = row.dataset.historyPublishedTurn;
            publicationOwners.set(turn, target);
            global.LibraryTransfer?.renderPublishedReply(target, published.get(turn) || [], ctx._ref, turn);
          }
        }
        if (pageHost) summaries.apply(pageHost);
      };
      paint();
      for (const { id, index } of workCards) {
        const row = owners.get(index);
        if (!row) continue;
        const slot = document.createElement('section');
        slot.dataset.workCardSlot = id;
        row.insertBefore(slot, row.querySelector(':scope > .nmsg'));
      }
      // Late evidence can also belong to old requirement replies with no inline declaration.
      if (ctx._snap?.execution?.requirementPreview || /data-local-media-declaration|<pre>|data-output-image-ref|!\[/.test(raw)) pageMedia.set(fragment, paint);
      if (history.toolPageBefore && fragment.firstElementChild && global.ChatToolDetails)
        fragment.firstElementChild.prepend(global.ChatDomPatch.htmlFragment(global.ChatToolDetails.earlierButton(snap)));
      pageBindings.set(fragment, page => {
        pageHost = page;
        summaries.apply(page);
        page.addEventListener('click', event => {
          const branch = event.target.closest('[data-local-fork]');
          if (branch) {
            event.stopPropagation();
            if (page.isConnected && !ctx._snap?.busy) global.LocalChatFork?.reply(pageContext, branch);
            return;
          }
          const olderTools = event.target.closest('[data-earlier-tools]');
          if (olderTools) {
            const generation = pageGeneration;
            void global.ChatToolDetails.loadEarlier(pageContext, snap, olderTools,
              () => page.isConnected && generation === pageGeneration, updated => {
                rememberExpandedPage(updated);
                const startAt = Number(page.firstElementChild.dataset.historyIndex);
                const endAt = Number(page.lastElementChild.dataset.historyIndex) + 1;
                const scroll = scrollOf(), position = capture();
                insertPage(pageMessages(updated, startAt, endAt, nextIsUser, expandedTools), false, page);
                if (scroll && !position?.follow && position?.anchor) {
                  const anchor = archive?.querySelector('[data-history-index="' + position.anchor.index + '"]');
                  if (anchor) scroll.scrollTop += anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top - position.anchor.offset;
                }
              });
            return;
          }
          if (global.ChatTools.toggleGroup(event.target, ctx._openToolGroup)) return;
          const thought = event.target.closest('[data-think]');
          if (thought) {
            const open = thought.closest('.nthink').classList.toggle('open');
            const key = thought.getAttribute('data-think');
            if (open) ctx._openThink.add(key);
            else ctx._openThink.delete(key);
            thought.setAttribute('aria-expanded', String(open));
            return;
          }
          const button = event.target.closest('[data-tool],[data-tool-detail-retry]');
          if (!button) return;
          const retry = button.dataset.toolDetailRetry;
          if (global.ChatToolDetails?.activate(pageContext, retry || button.dataset.tool, (retry !== null && retry !== undefined))) event.stopPropagation();
        });
      });
      return fragment;
    }
    function earliestLiveIndex() {
      const snap = ctx._snap, first = Math.max(0, (snap?.messages?.length || 0) - (ctx._messageWindowSize || 80));
      return snap?.history?.messageIndices?.[first] ?? (Number(snap?.history?.messageStart) || 0) + first;
    }
    function alignEarlier(snap, first) {
      const next = revisionOf(snap);
      if (key() && next !== binding.revision) {
        pageGeneration++; binding.revision = next; binding.stale = false;
        cache.enter(binding.key, next);
      }
      if (!archive) return;
      if (revisionOf(tail) !== next) { closeEarlier(); return; }
      refreshPublished();
      // A bounded live tail can slide past messages the reader has already loaded.
      if (gap) {
        boundary = first; tail = snap;
        if (gapStart < first) return;
        removeGap(); boundary = gapStart;
      }
      if (first > boundary) {
        const previous = tail?.history;
        // The cursor bounds cover hidden internal messages too. Only visible
        // owners are present in messageIndices, so first - 1 can be absent.
        if (!previous?.messageIndices?.includes(boundary) || !(first <= previous.messageEnd)) { closeEarlier(); return; }
        const nextIndex = snap.history?.messageIndices?.indexOf(first) ?? -1;
        insertPage(pageMessages(tail, boundary, first, snap.messages?.[nextIndex]?.role === 'user'), false);
      } else if (first < boundary) {
        while (archive.lastElementChild) {
          const page = archive.lastElementChild;
          while (page.lastElementChild && Number(page.lastElementChild.dataset.historyIndex) >= first) {
            publicationOwners.delete(page.lastElementChild.dataset.historyPublishedTurn);
            page.lastElementChild.remove();
          }
          if (page.childElementCount) break;
          page.remove();
        }
        if (!archive.childElementCount) { closeEarlier(); return; }
      }
      boundary = first; tail = snap;
    }
    function insertPage(fragment, prepend, replaced) {
      if (!fragment.childElementCount) return;
      const page = document.createElement('div');
      page.className = 'nchat-history-page'; page.append(fragment);
      const media = pageMedia.get(fragment);
      const hydrate = () => {
        const options = { ref: ctx._ref, api: ctx._api() };
        global.ChatOutputLinks?.hydrateImages(page, ctx._outs || [], options);
        global.ChatOutputLinks?.hydrateVideos(page, ctx._outs || [], options);
        global.ChatDeliveries?.hydrate(page, { ...options, snapshot: ctx._snap });
      };
      if (media) pageMedia.set(page, () => { media(); hydrate(); });
      if (replaced) replaced.replaceWith(page);
      else if (prepend) archive.prepend(page);
      else archive.insertBefore(page, gap || null);
      pageBindings.get(fragment)?.(page);
      ctx._workCards?.paintPage?.(page);
      hydrate();
      global.ChatMedia?.hydrate(page);
      global.ConversationAttachments?.hydrateMessageImages?.(page, { ref: ctx._ref, api: ctx._api() });
      // Measure the new block once. Chromium can now skip layout for distant
      // pages without changing the height of history above the reading anchor.
      page.style.containIntrinsicBlockSize = 'auto ' + page.getBoundingClientRect().height + 'px';
      page.style.contentVisibility = 'auto';
    }
    async function readPage(end, current) {
      const cached = cache.find(key(), revision(), h => h.messageEnd === end ||
        (h.messageEnd > end && h.messageStart <= Math.max(0, end - 80)));
      if (cached) return cached;
      const version = revisionOf(ctx._snap), generation = pageGeneration;
      const reply = await ctx._api().snapshot(ctx._ref, { messageEnd: end, messageLimit: 80, toolLimit: 160 });
      if (!current() || generation !== pageGeneration) return null;
      const snap = reply?.snapshot, history = snap?.history;
      if (!reply?.ok || history?.messageEnd !== end || !(history.messageStart < end))
        throw Error(reply?.reason || tr('更早的对话暂时加载失败，请稍后重试'));
      if (version && history.pageRevision && version !== history.pageRevision) {
        closeEarlier(); pageGeneration++;
        if (key()) { binding.stale = true; cache.enter(binding.key, ''); }
        throw Error(tr('更早的对话暂时加载失败，请稍后重试'));
      }
      cache.save(key(), revision(), snap);
      return snap;
    }
    function mountPage(list, snap, start, end, prepend) {
      if (!archive) {
        archive = document.createElement('div'); archive.className = 'nchat-inner nchat-archive';
        boundary = earliestLiveIndex(); tail = ctx._snap; list.before(archive);
      }
      insertPage(pageMessages(snap, start, end), prepend);
      if (prepend) archive.dataset.historyStart = start;
    }
    // Earlier pages share the scroll container, without replacing the live snapshot.
    async function openEarlier(end, current) {
      const scroll = scrollOf(), list = scroll?.querySelector('#nchatList');
      if (!list || end <= 0) return;
      const generation = pageGeneration, snap = await readPage(end, current);
      if (!snap || generation !== pageGeneration || !current() || !list.isConnected || scroll.__soduworkScrollFollow?.follow) return;
      if (end !== Number(archive?.dataset.historyStart ?? earliestLiveIndex())) return;
      const anchor = archive?.firstElementChild || list;
      const previous = anchor.getBoundingClientRect().top;
      mountPage(list, snap, Math.max(snap.history.messageStart, end - 80), end, true);
      if (!scroll.__soduworkScrollFollow?.follow) scroll.scrollTop += anchor.getBoundingClientRect().top - previous;
    }
    // Jump directly to an old bookmark. Keep an explicit control between
    // disjoint ranges so scrolling never presents them as adjacent messages.
    function showGap(start) {
      gapStart = start;
      const button = document.createElement('button');
      gap = button; button.type = 'button'; button.className = 'nchat-history-gap';
      button.textContent = tr('加载后续记录'); archive.append(button);
      const current = () => gap === button && button.isConnected && !scrollOf()?.__soduworkScrollFollow?.follow;
      let loading = false;
      async function loadNext() {
        if (!current() || loading) return;
        loading = true; button.setAttribute('aria-busy', 'true');
        try {
          let end = Math.min(boundary, gapStart + 80);
          // A byte-limited page may start after the gap. Shrink the request
          // toward our cursor until its leading boundary covers the next row.
          while (current() && end > gapStart) {
            const snap = await readPage(end, current);
            if (!snap || !current()) return;
            if (snap.history.messageStart > gapStart) {
              if (end <= gapStart + 1) throw Error('Non-advancing history page');
              end = gapStart + Math.max(1, Math.floor((end - gapStart) / 2));
              continue;
            }
            const until = Math.min(end, boundary);
            insertPage(pageMessages(snap, gapStart, until), false); gapStart = until;
            if (until >= boundary) removeGap();
            else button.textContent = tr('加载后续记录');
            break;
          }
        } catch {
          if (current()) button.textContent = tr('加载失败，点击重试');
        } finally { loading = false; button.removeAttribute('aria-busy'); }
      }
      button.onclick = loadNext;
      // While reading down, fill one page when the next range enters view.
      // Browser geometry notifications avoid a layout read on every scroll tick.
      const scroll = scrollOf(), state = scroll?.__soduworkScrollFollow, interaction = state?.interaction || 0;
      if (global.IntersectionObserver && state) {
        observeGap = new global.IntersectionObserver(entries => {
          if (entries.some(item => item.isIntersecting) && state.interaction > interaction &&
              (state.userIntent === 'down' || state.pointerActive) && button.textContent === tr('加载后续记录')) void loadNext();
        }, { root: scroll, rootMargin: '0px 0px 96px' });
        observeGap.observe(button);
      }
    }
    async function openAnchor(index, current) {
      const scroll = scrollOf(), list = scroll?.querySelector('#nchatList'), first = earliestLiveIndex();
      if (!list || archive || index >= first || index < 0) return;
      const generation = pageGeneration;
      let snap = cache.find(key(), revision(), h => h.messageIndices.includes(index));
      let end = Math.min(first, snap ? snap.history.messageEnd : index + 40);
      if (!snap) snap = await readPage(end, current);
      if (!snap || !current()) return;
      if (snap.history.messageStart > index) {
        end = index + 1; snap = await readPage(end, current);
      }
      if (!snap || generation !== pageGeneration || !current() || archive || !list.isConnected || !snap.history.messageIndices.includes(index)) return;
      end = Math.min(end, earliestLiveIndex());
      if (end <= index) return;
      mountPage(list, snap, snap.history.messageStart, end, true);
      if (end < boundary) showGap(end);
    }
    const scrollOf = () => ctx._mount()?.querySelector('#nchatScroll');
    const messageNodes = scroll => [...(scroll?.querySelectorAll('[data-chat-node^="message:"]') || [])]
      .filter(node => /^message:\d+$/.test(node.dataset.chatNode || ''));
    const windowSize = () => Number(ctx._snap?.history?.messageLimit) ||
      Number(ctx._snap?.history?.loadedMessages) || Number(ctx._messageWindowSize) || 80;
    function capture() {
      const scroll = scrollOf();
      if (!scroll || !ctx._ref) return null;
      const start = Math.max(0, Number(ctx._snap?.history?.messageStart) || 0);
      const reading = { top: Math.max(0, Number(scroll.scrollTop) || 0),
        follow: scroll.__soduworkScrollFollow?.follow === true,
        messageLimit: Math.min(2000, Math.max(80, windowSize())), messageStart: start };
      if (reading.follow) return reading;
      const bounds = scroll.getBoundingClientRect();
      const visible = item => {
        const box = item.getBoundingClientRect(); return box.bottom > bounds.top && box.top < bounds.bottom;
      };
      // Page boxes retain their measured height offscreen. Only measure rows
      // in pages intersecting the viewport, never wake an entire long transcript.
      let historical;
      for (const page of archive?.children || []) {
        if (!visible(page)) continue;
        historical = Array.from(page.children).find(visible);
        if (historical) break;
      }
      if (historical) {
        reading.anchor = { index: Number(historical.dataset.historyIndex), offset: historical.getBoundingClientRect().top - bounds.top };
        return reading;
      }
      const node = messageNodes(scroll).find(visible);
      if (node) reading.anchor = { index: ctx._snap?.history?.messageIndices?.[Number(node.dataset.chatNode.slice(8))] ??
          start + Number(node.dataset.chatNode.slice(8)),
        offset: node.getBoundingClientRect().top - bounds.top };
      return reading;
    }
    async function restore(reading, isCurrent = () => true, direct = false) {
      if (!reading || reading.follow !== false || !ctx._ref) return false;
      const scroll = scrollOf(), ref = ctx._ref, epoch = ctx._viewEpoch, scope = ctx._draftScopeEpoch;
      const interaction = scroll?.__soduworkScrollFollow?.interaction || 0;
      const current = () => isCurrent() && ref === ctx._ref && epoch === ctx._viewEpoch && scope === ctx._draftScopeEpoch &&
        scroll === scrollOf() && interaction === (scroll?.__soduworkScrollFollow?.interaction || 0);
      scroll?.__soduworkScrollFollow?.pause?.();
      const total = Number(ctx._snap?.history?.totalMessages) || ctx._snap?.messages?.length || 0;
      const start = Number.isSafeInteger(reading.messageStart) ? reading.messageStart : total;
      // A bookmark saved by an older client may request a 2,000-message
      // live window. Recover its absolute anchor through the same cursor pages.
      const cap = Number.isSafeInteger(reading.anchor?.index) && ctx._openEarlierPage &&
        Number.isSafeInteger(ctx._snap?.history?.messageEnd) ? 160 : 2000;
      const limit = Math.min(cap, Math.max(80, Number(reading.messageLimit) || 80, total - start));
      const seek = direct && Number.isSafeInteger(reading.anchor?.index) && Number.isSafeInteger(ctx._snap?.history?.messageEnd);
      if (!seek && limit > windowSize()) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const before = ctx._snap;
          const reply = await ctx._api()?.snapshot(ref, { messageLimit: limit, toolLimit: limit * 2 });
          if (!current() || !reply?.ok || !reply.snapshot) return false;
          // The request expands subsequent runtime publications too. Prefer a
          // newer event covering this window; retry a stale initial refresh.
          if (ctx._snap === before) { ctx._snap = mergeDevicePageSnapshot(ctx._snap, reply.snapshot); break; }
          if (windowSize() >= limit) break;
          if (attempt === 2) return false;
        }
        ctx._messageWindowSize = Math.max(limit, windowSize());
        ctx._render();
      }
      if (Number.isSafeInteger(reading.anchor?.index)) {
        let end = Number(archive?.dataset.historyStart ?? earliestLiveIndex());
        try {
          if (seek && reading.anchor.index < end) {
            await openAnchor(reading.anchor.index, current);
            if (!current() || !archive) return false;
          }
          while (!seek && current() && reading.anchor.index < end) {
            await openEarlier(end, current);
            const start = Number(archive?.dataset.historyStart);
            if (!(start < end)) return false;
            end = start;
          }
        } catch { return false; }
      }
      return new Promise(resolve => {
        let frames = 0, stable = 0;
        const paint = fn => global.requestAnimationFrame ? global.requestAnimationFrame(fn) : global.setTimeout(fn, 16);
        const apply = () => {
          if (!current() || !scroll) { resolve(false); return; }
          if (scroll.__soduworkScrollFollow?.pause) scroll.__soduworkScrollFollow.pause();
          else if (scroll.__soduworkScrollFollow) scroll.__soduworkScrollFollow.follow = false;
          const anchor = reading.anchor;
          const indices = ctx._snap?.history?.messageIndices;
          const localIndex = Array.isArray(indices) ? indices.indexOf(anchor?.index) :
            anchor?.index - (Number(ctx._snap?.history?.messageStart) || 0);
          const node = archive?.querySelector('[data-history-index="' + Number(anchor?.index) + '"]') ||
            (Number.isSafeInteger(localIndex) && messageNodes(scroll).find(item => item.dataset.chatNode === 'message:' + localIndex));
          const top = node && Number.isFinite(anchor.offset)
            ? Math.max(0, scroll.scrollTop + node.getBoundingClientRect().top - scroll.getBoundingClientRect().top - anchor.offset)
            : Math.max(0, Number(reading.top) || 0);
          stable = Math.abs(scroll.scrollTop - top) < 1 ? stable + 1 : 0;
          scroll.scrollTop = top;
          // content-visibility materializes messages after they enter the
          // viewport, changing estimated heights. Recheck after paint, bounded
          // to this navigation and interrupted immediately by user scrolling.
          if (++frames < 20 && stable < 3) paint(apply);
          else resolve(true);
        };
        paint(apply);
      });
    }
    async function revealSearchMatch(query, isCurrent = () => true, hit) {
      const words = String(query || '').toLocaleLowerCase().split(/\s+/u).filter(Boolean);
      if (!words.length || !isCurrent()) return false;
      const ref = ctx._ref, epoch = ctx._viewEpoch, scope = ctx._draftScopeEpoch;
      const current = () => isCurrent() && ref === ctx._ref && epoch === ctx._viewEpoch && scope === ctx._draftScopeEpoch;
      if (ctx._snap?.devicePage && hit?.pageRevision) {
        // The worker searched full text and titles. The display page can omit
        // both, so seek its absolute hit only in the same transcript revision.
        const index = hit.messageIndex;
        if (hit.pageRevision !== revisionOf(ctx._snap) || !Number.isSafeInteger(index) ||
            index < 0 || index >= ctx._snap.history.totalMessages) return false;
        if (archive && index < earliestLiveIndex() && !archive.querySelector('[data-history-index="' + index + '"]'))
          closeEarlier();
        return restore({ follow: false, messageStart: index, anchor: { index, offset: 24 } }, current, true);
      }
      if (!await restore({ top: 0, follow: false, messageStart: 0, messageLimit: 2000 }, current) || !current()) return false;
      const title = String(ctx._snap?.title || '').toLocaleLowerCase();
      const index = (ctx._snap?.messages || []).findIndex(message => {
        const text = [title, message.text, ...(message.blocks || []).filter(block => block.kind === 'text').map(block => block.text)].join(' ').toLocaleLowerCase();
        return words.every(word => text.includes(word));
      });
      if (index < 0) return false;
      const absolute = ctx._snap?.history?.messageIndices?.[index] ?? (Number(ctx._snap?.history?.messageStart) || 0) + index;
      return restore({ follow: false, messageStart: absolute, anchor: { index: absolute, offset: 24 } }, current);
    }
    return { bind, leave, resume, clear, rememberExpandedPage, capture, restore, revealSearchMatch, earliestLiveIndex, openEarlier, closeEarlier, alignEarlier };
  }
  global.ChatReadingPosition = { create, createPageCache };
})(window);
