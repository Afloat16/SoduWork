/* Download state and result notices are shared by the desktop library surfaces. */
(function (global) {
  'use strict';
  const doc = global.document;
  const jobs = new Map(), requests = new Map(), listeners = new Set(), notices = [];
  const indicators = new WeakMap();
  const MAX_NOTICES = 8, MAX_RECENT_DOWNLOADS = 24;
  const SUCCESS_NOTICE_MS = 8000;
  const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
  const scope = () => String(global.SoduWorkAPI?.taskStorageKey?.('ops') || '');
  const tx = text => global.SoduWorkI18n?.t(text, text) || text;
  const key = (id, member) => JSON.stringify([String(id), member?.path || '', member?.archive === true]);
  const pending = row => row?.status === 'downloading' || row?.status === 'saving';
  const stale = () => ({ ok: false, status: 'stale' });
  let owner = scope(), host, shown, noticeTimer, watchedDialogs = [];

  function signal(row) {
    for (const listener of listeners) {
      try { listener(row); } catch (_) { /* Another surface may still need the update. */ }
    }
  }

  function reset() {
    owner = scope();
    jobs.clear();
    requests.clear();
    notices.length = 0;
    renderNotice();
    signal(null);
  }

  function syncOwner() {
    if (owner !== scope()) reset();
    return owner;
  }

  function current(job) {
    return job.owner === syncOwner() && jobs.get(job.key) === job;
  }

  function get(id, member) {
    syncOwner();
    return jobs.get(key(id, member))?.row || null;
  }

  function subscribe(callback) {
    listeners.add(callback);
    return () => listeners.delete(callback);
  }

  function formatBytes(value) {
    const unit = value < 1024 ? 0 : Math.min(SIZE_UNITS.length - 1, Math.floor(Math.log2(value) / 10));
    return (value / 1024 ** unit).toLocaleString(doc.documentElement.lang || undefined, {
      maximumFractionDigits: unit ? 1 : 0,
    }) + ' ' + SIZE_UNITS[unit];
  }

  function paint(element, id, member) {
    if (!element) return false;
    const row = get(id, member), busy = pending(row);
    if (element.hidden === busy) element.hidden = !busy;
    if (!busy) return false;
    let indicator = indicators.get(element);
    if (!indicator) {
      indicator = { label: doc.createElement('span'), bar: doc.createElement('progress') };
      element.classList.add('library-download-progress');
      element.replaceChildren(indicator.label, indicator.bar);
      indicators.set(element, indicator);
    }
    const waitingForSave = String(id).startsWith('local-') && !row.hasProgress;
    const label = tx(waitingForSave ? '等待选择保存位置' : row.status === 'saving' ? '正在保存…' :
      row.hasProgress ? '正在下载' : '正在准备下载…');
    const knownTotal = row.total > 0 && row.received <= row.total;
    const ratio = row.status === 'downloading' && knownTotal ? row.received / row.total : null;
    const transferred = row.hasProgress ? ' · ' + formatBytes(row.received) + (knownTotal ? ' / ' + formatBytes(row.total) : '') : '';
    const description = label + transferred + (ratio === null ? '' : ' · ' + Math.floor(ratio * 100) + '%');
    if (indicator.label.textContent !== description) indicator.label.textContent = description;
    indicator.bar.hidden = waitingForSave;
    indicator.bar.setAttribute('aria-label', label);
    const exact = count => count.toLocaleString(doc.documentElement.lang || undefined) + ' B';
    indicator.bar.title = row.hasProgress ? exact(row.received) + (knownTotal ? ' / ' + exact(row.total) : '') : '';
    indicator.bar.max = 1;
    if (ratio === null) indicator.bar.removeAttribute('value');
    else indicator.bar.value = ratio;
    return true;
  }

  function progress(event) {
    const job = requests.get(event?.requestId);
    if (!job || !current(job) || !['downloading', 'saving'].includes(event.phase) ||
        (job.row.status === 'saving' && event.phase === 'downloading')) return;
    const received = Number.isSafeInteger(event.received) ? Math.max(job.row.received, event.received) : job.row.received;
    const incomingTotal = Number.isSafeInteger(event.total) && event.total > 0 ? event.total : null;
    const reportedTotal = event.phase === 'saving' ? job.row.total ?? incomingTotal : incomingTotal ?? job.row.total;
    const total = reportedTotal >= received ? reportedTotal : null;
    if (job.row.hasProgress && received === job.row.received && total === job.row.total && event.phase === job.row.status) return;
    job.row = { ...job.row, status: event.phase, received, total, hasProgress: true };
    signal(job.row);
  }

  function element(tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function button(text, className, onClick) {
    const node = element('button', className, text);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  }

  function mountNotice() {
    if (!host) return;
    // A modal makes the rest of the document inert. The notice's buttons must
    // stay usable during a preview and return to the workspace when it closes.
    const dialogs = [...doc.querySelectorAll('dialog:modal')];
    watchDialogClosures(dialogs);
    const onlyPreviews = dialogs.every(dialog => dialog.matches('.library-preview-dialog'));
    const destination = onlyPreviews && dialogs.at(-1) || doc.body;
    if (destination && host.parentNode !== destination) destination.append(host);
    if (!mayAutoDismiss(shown)) stopNoticeTimer();
    else if (noticeTimer === undefined) startNoticeTimer();
  }

  function watchDialogClosures(dialogs) {
    // The renderer can close and remove a dialog together. Listen to its
    // synchronous beforetoggle event and keep a direct close fallback.
    for (const type of ['beforetoggle', 'close']) {
      for (const dialog of watchedDialogs) dialog.removeEventListener(type, moveNotice);
      for (const dialog of dialogs) dialog.addEventListener(type, moveNotice);
    }
    watchedDialogs = dialogs;
  }

  function moveNotice() {
    if (host) queueMicrotask(mountNotice);
  }

  function stopNoticeTimer() {
    if (noticeTimer !== undefined) global.clearTimeout(noticeTimer);
    noticeTimer = undefined;
  }

  function mayAutoDismiss(job) {
    return shown === job && job?.row.status === 'success' && !job.revealError && !job.revealing &&
      host?.isConnected && !host.matches(':hover') && !host.contains(doc.activeElement) &&
      !doc.querySelector('dialog:modal:not(.library-preview-dialog)');
  }

  function startNoticeTimer() {
    stopNoticeTimer();
    const job = shown;
    if (!mayAutoDismiss(job)) return;
    noticeTimer = global.setTimeout(() => {
      noticeTimer = undefined;
      if (mayAutoDismiss(job) && current(job)) dismiss(job);
    }, SUCCESS_NOTICE_MS);
  }

  function dismiss(job) {
    const index = notices.indexOf(job);
    if (index < 0) return;
    const restoreFocus = host?.contains(doc.activeElement);
    notices.splice(index, 1);
    renderNotice();
    if (restoreFocus) {
      const next = host?.querySelector('.library-download-notice-close') || job.trigger;
      if (next?.isConnected) next.focus({ preventScroll: true });
    }
  }

  async function reveal(job, action) {
    if (!current(job) || action.disabled || !job.row.receipt) return;
    const hadFocus = doc.activeElement === action;
    action.disabled = true;
    job.revealing = true;
    stopNoticeTimer();
    let result;
    try { result = await global.soduWorkAPI.revealLibraryDownload({ receipt: job.row.receipt }); }
    catch (_) { /* A failed reveal does not change the download outcome. */ }
    job.revealing = false;
    if (!current(job) || !notices.includes(job)) return;
    if (result?.ok) dismiss(job);
    else {
      job.revealError = result?.message || '打开文件位置失败';
      renderNotice(true);
      if (hadFocus && doc.activeElement === doc.body) {
        host?.querySelector('.library-download-notice-close')?.focus({ preventScroll: true });
      }
    }
  }

  function renderNotice(refresh) {
    const job = notices[0];
    if (!doc || !job) {
      stopNoticeTimer();
      watchDialogClosures([]);
      host?.remove();
      host = shown = null;
      return;
    }
    if (!host) {
      host = element('aside', 'library-download-notices');
      host.addEventListener('mouseenter', stopNoticeTimer);
      host.addEventListener('mouseleave', startNoticeTimer);
      host.addEventListener('focusin', stopNoticeTimer);
      host.addEventListener('focusout', event => {
        if (!host?.contains(event.relatedTarget)) queueMicrotask(startNoticeTimer);
      });
    }
    mountNotice();
    if (shown === job && !refresh) return;
    shown = job;
    const row = job.row;
    const card = element('div', 'library-download-notice');
    card.dataset.status = row.status;
    const content = element('div', 'library-download-notice-content');
    content.setAttribute('role', 'status');
    content.setAttribute('aria-live', 'polite');
    content.setAttribute('aria-atomic', 'true');
    const title = row.status === 'failed' ? '下载失败' : row.receipt ? '下载完成' : '正在下载';
    const detail = job.revealError || row.message;
    const close = button('×', 'library-download-notice-close', () => dismiss(job));
    close.setAttribute('aria-label', tx('关闭'));
    card.append(content, close);
    if (row.receipt && !job.revealError && global.soduWorkAPI?.revealLibraryDownload) {
      const action = button(tx('打开文件位置'), 'library-download-notice-action', () => void reveal(job, action));
      card.append(action);
    } else if (row.status === 'failed' && row.retryable) {
      card.append(button(tx('重试'), 'library-download-notice-action', () => {
        if (!current(job)) return;
        dismiss(job);
        void start(row.id, job.requestedFilename, row.member);
      }));
    }
    host.replaceChildren(card);
    startNoticeTimer();
    // Make the live region observable before inserting the announcement.
    queueMicrotask(() => {
      if (shown !== job || !card.isConnected) return;
      content.append(element('strong', '', tx(title)), element('span', 'library-download-notice-name', row.filename));
      if (detail && detail !== title) content.append(element('span', 'library-download-notice-detail', tx(detail)));
    });
  }

  function settle(job, result) {
    if (!current(job)) return stale();
    requests.delete(job.row.requestId);
    if (result?.code === 'STALE_TASK_SCOPE') {
      jobs.delete(job.key);
      signal(null);
      return stale();
    }
    const status = result?.ok === true ? 'success' : result?.cancelled || result?.canceled ? 'cancelled' : 'failed';
    job.row = { ...job.row, status, ok: status === 'success',
      filename: typeof result?.filename === 'string' && result.filename || job.row.filename,
      ...(typeof result?.receipt === 'string' && status === 'success' ? { receipt: result.receipt } : {}),
      ...(status === 'failed' ? { code: result?.code, message: typeof result?.message === 'string' ? result.message.slice(0, 500) : '',
        retryable: result?.retryable === true } : {}) };
    if (status !== 'cancelled') {
      if (notices.length >= MAX_NOTICES) notices.splice(1, 1);
      notices.push(job);
      renderNotice();
    }
    // The retained results are for surfaces that re-render during a transfer.
    // They are not an app-wide download history.
    let excess = jobs.size - requests.size - notices.length - MAX_RECENT_DOWNLOADS;
    if (excess > 0) {
      for (const [entryKey, entry] of jobs) {
        if (pending(entry.row) || notices.includes(entry)) continue;
        jobs.delete(entryKey);
        if (--excess === 0) break;
      }
    }
    signal(job.row);
    return job.row;
  }

  function failureResponse(error) {
    const status = Number(error?.status);
    const retryable = error?.retryable ?? (status === 408 || status === 429 || status >= 500 ||
      ['ETIMEDOUT', 'ECONNRESET', 'ERR_NETWORK', 'NETWORK_ERROR'].includes(error?.code));
    const message = error?.code === 'CLIENT_AUTH_REQUIRED' || status === 401 || status === 403
      ? '无法下载，请检查登录状态和文件访问权限' : error?.publicMessage;
    return { code: error?.code, retryable, message,
      cancelled: Boolean(error?.cancelled || error?.canceled) };
  }

  function start(id, filename, member) {
    const jobOwner = syncOwner(), jobKey = key(id, member);
    const earlier = jobs.get(jobKey);
    if (pending(earlier?.row)) return earlier.promise;
    if (earlier) dismiss(earlier);
    const target = member?.path ? { path: member.path, archive: member.archive === true } : undefined;
    const requestId = global.crypto.randomUUID();
    const name = target?.path.split('/').at(-1) || String(filename || tx('资料'));
    const job = { key: jobKey, owner: jobOwner, requestedFilename: filename, trigger: doc?.activeElement,
      row: { id, member: target, filename: name, requestId, status: 'downloading', received: 0, total: null } };
    job.promise = Promise.resolve().then(async () => {
      if (!current(job)) return stale();
      let result;
      try { result = await global.SoduWorkAPI.downloadLibraryItem(id, filename, target, { requestId }); }
      catch (error) { result = failureResponse(error); }
      return settle(job, result);
    });
    jobs.set(jobKey, job);
    requests.set(requestId, job);
    signal(job.row);
    return job.promise;
  }

  const unregister = global.soduWorkAPI?.onLibraryDownloadProgress?.(progress);
  global.addEventListener('soduwork-data-scope-changed', reset);
  global.addEventListener('soduwork-client-auth-required', reset);
  global.addEventListener('soduwork-device-auth', syncOwner);
  global.addEventListener('soduwork-locale-change', () => renderNotice(true));
  global.addEventListener('beforeunload', () => { stopNoticeTimer(); watchDialogClosures([]); unregister?.(); }, { once: true });
  doc?.addEventListener('close', moveNotice, true);
  doc?.addEventListener('toggle', moveNotice, true);
  global.SoduWorkLibraryDownloads = { start, get, subscribe, paint };
})(window);
