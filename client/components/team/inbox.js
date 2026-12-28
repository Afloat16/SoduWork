/* Unclaimed requirements and manager assignment share the scoped inbox response. */
(function () {
  'use strict';

  let INBOX = [], assignables = [], _reqSeq = 0;
  const pending = new Set(), failures = new Map();
  const _PRIO = { low: '低', high: '高', critical: '紧急' };
  const _fmtD = (ms) => { if (!ms) return ''; const d = new Date(ms); return (d.getMonth() + 1) + '/' + d.getDate(); };

  function _ttPriorityBadge(priority) {
    if (typeof priority !== 'string' || !Object.hasOwn(_PRIO, priority)) return '';
    return `<span class="tt-prio tt-prio-${priority}">${_PRIO[priority]}</span>`;
  }

  function _esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function _ibCard(t) {
    const prio = _ttPriorityBadge(t.priority);
    const dom = t.domainName ? `<span class="ib-dom">${_esc(t.domainName)}</span>` : '';
    const flags = (t.urgent ? '<span class="ib-flag urg">紧急</span>' : '') + (t.important ? '<span class="ib-flag imp">重要</span>' : '');
    const due = t.due ? `<span class="tt-due">截 ${_fmtD(t.due)}</span>` : '';
    const from = (t.createdByName || t.teamName)
      ? `<div class="ib-from">来自 ${_esc(t.createdByName || '')}${t.teamName ? ' · ' + _esc(t.teamName) : ''}</div>` : '';
    const assign = (assignables.length && !t.repositoryIssue)
      ? `<select class="ib-assign-sel" data-assign="${_esc(t.id)}"><option value="">分配给…</option>` +
        assignables.map((m) => `<option value="${_esc(m.userId)}">${_esc(m.name)}</option>`).join('') + '</select>'
      : '';
    return `<div class="ib-card" data-tid="${_esc(t.id)}">
      <div class="ib-top"><div class="ib-title">${_esc(t.title)}</div>${prio}</div>
      <div class="ib-meta">${dom}${flags}${due}<span class="ib-wait">已等 ${_esc(t.waiting || '')}</span></div>
      ${from}
      <div class="ib-act">${assign}<button class="ib-claim" data-claim="${_esc(t.id)}">认领</button></div>
    </div>`;
  }
  function _inbox() {
    let h = '<div class="tp-inbox-hint">选择「认领」，把这条需求分配给自己。</div>';
    h += '<div class="tp-inbox-err" id="ibErr"></div>';
    if (!INBOX.length) {
      /* Use a centered illustrated empty state. */
      return h + '<div class="ib-empty">' +
        '<svg viewBox="0 0 24 24"><path d="M4 13h4l1.4 2.6h5.2L16 13h4"/><path d="M6.2 5h11.6l2.2 8v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-4z"/></svg>' +
        '<b>收件箱空空的</b><span>派给团队（不指定人）的需求会出现在这里，谁有空谁认领</span></div>';
    }
    if (INBOX.length > 6) h += '<div class="tt-toolrow"><input class="tt-search" id="ibSearch" placeholder="搜待认领需求…"></div>';
    // Group inbox requirements into separate department pools.
    const groups = Object.create(null), order = [];
    INBOX.forEach((t) => { const k = t.teamId || '_'; if (!groups[k]) { groups[k] = []; order.push(k); } groups[k].push(t); });
    h += order.map((k) => {
      const items = groups[k];
      const name = _esc(items[0].teamName || '本团队');
      return `<div class="ib-pool"><div class="ib-pool-head"><span class="ib-pool-name">${name}</span><span class="ib-pool-n">${items.length}</span></div>
        <div class="ib-list">${items.map(_ibCard).join('')}</div></div>`;
    }).join('');
    return h;
  }
  function _bindInbox() {
    const seq = _reqSeq;
    const ibs = document.getElementById('ibSearch');
    if (ibs) ibs.addEventListener('input', () => {
      const q = ibs.value.trim().toLowerCase();
      document.querySelectorAll('#inboxBody .ib-pool').forEach((pool) => {
        let vis = 0;
        pool.querySelectorAll('.ib-card').forEach((c) => {
          const t = (c.querySelector('.ib-title') || {}).textContent || '';
          const ok = !q || t.toLowerCase().includes(q);
          c.style.display = ok ? '' : 'none'; if (ok) vis++;
        });
        pool.style.display = vis ? '' : 'none';   // Hide pools with no matching items.
      });
    });
    document.querySelectorAll('#inboxBody [data-assign], #inboxBody [data-claim]').forEach(control => {
      const assign = control.hasAttribute('data-assign');
      const tid = control.getAttribute(assign ? 'data-assign' : 'data-claim');
      control.disabled = pending.has(tid) || failures.has(tid);
      control.addEventListener(assign ? 'change' : 'click', e => {
        e.stopPropagation();
        if (seq !== _reqSeq || pending.has(tid) || failures.has(tid) || !INBOX.some(t => t.id === tid)) return;
        const uid = assign ? control.value : '';
        if (assign && !uid) return;
        control.closest('.ib-act').querySelectorAll('select, button').forEach(el => { el.disabled = true; });
        if (!assign) control.textContent = '认领中…';
        return _submit(tid, uid, assign && (control.selectedOptions[0]?.textContent || '成员'));
      });
    });
  }

  async function _submit(tid, uid, who) {
    const seq = _reqSeq;
    pending.add(tid);
    let error = '';
    try {
      const result = uid ? await SoduWorkAPI.assignInboxTask(tid, uid) : await SoduWorkAPI.claimInboxTask(tid);
      if (result?.ok === false) throw new Error(result.detail || result.message || result.reason);
    } catch (err) {
      error = err?.message || (uid ? '分配失败' : '认领失败');
    }
    if (seq !== _reqSeq) return;
    pending.delete(tid);
    if (error) failures.set(tid, error);
    else {
      INBOX = INBOX.filter(t => t.id !== tid);
      _updateInboxBadges();
      if (uid && typeof petSay === 'function') petSay('已把这条需求分给 ' + who + ' ~');
    }
    // A failed write needs a fresh server snapshot. Wait for the other cards'
    // writes first so a retry cannot invalidate their results or restore stale rows.
    const message = [...failures.values()].join(' · ');
    if (message && !pending.size) return _fetchInbox(message);
    renderInboxBody(message);
  }
  function _updateInboxBadges() {
    const n = INBOX.length;
    try {
      if (window.setTeamCap && window.__teamCap) { window.__teamCap.inboxCount = n; window.setTeamCap(window.__teamCap); }
      /*
       * Request a capability and badge refresh in the desktop window, which owns the dock; the
       * workspace does not expose setTeamCap.
       */
      if (window.WinSync) WinSync.pushTeamCap();
    } catch (e) {}
  }

  function renderInboxBody(error = '') {
    const body = document.getElementById('inboxBody');
    if (!body) return;
    body.innerHTML = _inbox();
    body.scrollTop = 0;
    _bindInbox();
    const banner = document.getElementById('ibErr');
    if (banner && error) banner.textContent = error;
  }

  async function _fetchInbox(error = '') {
    const seq = ++_reqSeq;
    const body = document.getElementById('inboxBody');
    if (!body) return;
    INBOX = [];
    assignables = [];
    pending.clear();
    failures.clear();
    const status = document.createElement('div');
    status.className = 'ib-state';
    status.setAttribute('role', 'status');
    status.textContent = '正在加载…';
    body.replaceChildren(status);
    let data;
    try { data = await window.SoduWorkAPI?.getTeamInbox?.(); } catch (_) { data = null; }
    if (seq !== _reqSeq) return;
    if (data?.ok === false || !Array.isArray(data?.items) || data.items.some(item => !item?.id)) {
      const retry = document.createElement('button');
      retry.id = 'ibRetry';
      retry.type = 'button';
      retry.className = 'btn-mini';
      retry.textContent = '重新加载';
      retry.addEventListener('click', () => seq === _reqSeq && _fetchInbox(error));
      status.setAttribute('role', 'alert');
      status.textContent = '暂时无法刷新，请稍后重试。';
      if (error) {
        const detail = document.createElement('div');
        detail.textContent = error;
        status.appendChild(detail);
      }
      status.appendChild(retry);
      return;
    }
    INBOX = data.items;
    // Only managers receive potential assignees within their department subtree.
    assignables = Array.isArray(data.members) ? data.members.filter(m => m?.hasBox && m.userId) : [];
    _updateInboxBadges();
    renderInboxBody(error);
  }

  function openInboxPanel() {
    const p = document.getElementById('inboxPanel');
    if (!p) return;
    const wasOpen = p.classList.contains('show');
    _setMax(false);
    p.classList.add('show');
    if (typeof placeDockPopup === 'function') placeDockPopup(p);
    if (!wasOpen && typeof expandForOverlay === 'function') expandForOverlay();
    if (!wasOpen || !pending.size) _fetchInbox();
  }
  function closeInboxPanel() {
    const p = document.getElementById('inboxPanel');
    if (!p) return;
    const wasOpen = p.classList.contains('show');
    _reqSeq++;                                             // Invalidate in-flight requests.
    INBOX = [];
    assignables = [];
    pending.clear();
    failures.clear();
    const body = document.getElementById('inboxBody');
    if (body) body.textContent = '';
    p.classList.remove('show');
    document.body.classList.remove('tp-max-open');   // Restore the dock when the panel closes.
    // Decrement overlay depth only when transitioning from open to closed.
    // Closing an already-closed panel must not consume another panel's overlay count.
    if (wasOpen && typeof shrinkFromOverlay === 'function') shrinkFromOverlay();
  }

  /* Toggle maximized and normal panel sizes. */
  function _setMax(on) {
    const p = document.getElementById('inboxPanel'); const b = document.getElementById('inboxMax');
    if (!p) return;
    if (on) {
      // Clear dock positioning before maximizing to avoid conflicting inline offsets and transforms.
      p.classList.remove('pop-left');
      ['left', 'top', 'right', 'bottom'].forEach((k) => { p.style[k] = ''; });
    }
    p.classList.toggle('maximized', !!on);
    // Restore dock placement after leaving maximized mode.
    if (!on && p.classList.contains('show') && typeof placeDockPopup === 'function') placeDockPopup(p);
    // Move the dock aside while maximized and restore it on close.
    document.body.classList.toggle('tp-max-open', !!on);
    if (b) { b.textContent = on ? '⤡' : '⤢'; b.title = on ? '还原尺寸' : '最大化（开会/演示用）'; }
  }
  function _bind() {
    window.addEventListener('soduwork-data-scope-changed', () => {
      if (document.getElementById('inboxPanel')?.classList.contains('show')) _fetchInbox();
    });
    const c = document.getElementById('inboxClose');
    if (c) c.addEventListener('click', closeInboxPanel);
    const mx = document.getElementById('inboxMax');
    if (mx) mx.addEventListener('click', () => _setMax(!document.getElementById('inboxPanel').classList.contains('maximized')));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        const p = document.getElementById('inboxPanel');
        const page = document.documentElement.dataset.deskPanel;
        // Hosted pages and standalone main pages remain mounted; only desktop inbox overlays dismiss here.
        if (p && p.classList.contains('show') && !p.classList.contains('workspace-hosted') &&
            page !== 'inbox') closeInboxPanel();
      }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _bind);
  else _bind();

  window.openInboxPanel = openInboxPanel;
  window.closeInboxPanel = closeInboxPanel;
})();
