/* Shared copy menu and notification icons. */
function hideCtx() {
  const menu = document.getElementById('ctxMenu');
  if (menu) menu.classList.remove('show');
  if (typeof shrinkFromOverlay === 'function') shrinkFromOverlay();
}
function _showCopyMenu(px, py, text) {
  const menu = document.getElementById('ctxMenu');
  if (!menu) return;
  const n = text.length;
  menu.innerHTML = '<div class="ctx-title">已选中 ' + n + ' 个字</div>' +
    '<button class="ctx-item" id="ctxCopy">' +
    '<svg class="ico" viewBox="0 0 24 24"><path d="M9 9h10v10a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2z"/>' +
    '<path d="M15 5.5V4a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h1.5"/></svg>' +
    '<span>复制</span></button>';
  const b = document.getElementById('ctxCopy');
  if (b) {
    /* Preserve text selection while pressing the copy-menu item. */
    b.addEventListener('mousedown', e => e.preventDefault());
    b.addEventListener('click', async () => { hideCtx(); await _copyText(text); });
  }
  const mw = 160, mh = 72;
  if (px + mw > window.innerWidth - 8) px = window.innerWidth - mw - 8;
  if (py + mh > window.innerHeight - 8) py = window.innerHeight - mh - 8;
  menu.style.left = px + 'px'; menu.style.top = py + 'px';
  menu.classList.add('show');
  if (typeof expandForOverlay === 'function') expandForOverlay();
}

/*
 * Try navigator.clipboard.writeText, then copy through a temporary selected textarea. Do
 * not rely on the original selection, which menu interaction may clear.
 */
async function _copyText(text) {
  try { await navigator.clipboard.writeText(text); return _copyToast(true); } catch (e) { /* Use the clipboard fallback. */ }
  let ok = false;
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select(); ta.setSelectionRange(0, text.length);
    ok = document.execCommand('copy');
    document.body.removeChild(ta);
  } catch (e) { ok = false; }
  return _copyToast(ok);
}
function _copyToast(ok) {
  if (typeof petSay === 'function') petSay(ok ? '复制好了~' : '没复制成，试试 Ctrl+C');
  return ok;
}

/* Notification icons use theme-aware monochrome outlines, with color indicating notification type. */
const _NK_PATH = {
  notice: '<path d="M3 11v2a1 1 0 0 0 1 1h2l4 4V6L6 10H4a1 1 0 0 0-1 1z"/><path d="M16 8a5 5 0 0 1 0 8"/>',
  task: '<path d="M4 7h16v13H4z"/><path d="M4 7l2-3h12l2 3"/><path d="M10 12h4"/>',
  remind: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2M5 3L2.5 5.5M19 3l2.5 2.5"/>',
  recur: '<path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M3 21v-5h5"/>',
  system: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1"/>',
};
function _nkIcon(kind) {
  const p = _NK_PATH[kind] || _NK_PATH.notice;
  return '<svg class="np-svg" viewBox="0 0 24 24">' + p + '</svg>';
}
