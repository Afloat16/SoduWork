// Local connected preview only. Never reload a draft or active view automatically.
(() => {
  const current = document.querySelector('meta[name="soduwork-preview-build"]')?.content;
  if (!current) return;
  let checking = false, notice, dismissed = '';
  const text = (zh, en) => {
    try {
      const saved = window.localStorage?.getItem('flutter.soduwork_mobile.language');
      return /english|en-US/.test(saved || '') ? en : zh;
    } catch (_) { return zh; }
  };
  async function check() {
    if (document.hidden || checking) return;
    checking = true;
    try {
      const response = await fetch('/__mobile_local__/preview-version', {
        cache: 'no-store', credentials: 'omit', redirect: 'error',
      });
      if (!response.ok) return;
      const {buildId} = await response.json();
      if (typeof buildId !== 'string' || !/^\d{8}T\d{9}Z-[a-f0-9]{6}$/.test(buildId) ||
          buildId === current || buildId === dismissed || notice) return;
      notice = document.createElement('div');
      notice.setAttribute('role', 'status');
      Object.assign(notice.style, {position: 'fixed', zIndex: '2147483647',
        top: 'max(8px, env(safe-area-inset-top))', left: '12px', right: '12px',
        padding: '12px 14px', display: 'flex', alignItems: 'center', gap: '12px',
        borderRadius: '18px', background: '#202123', color: '#fff',
        boxShadow: '0 6px 24px #0002', font: '14px system-ui, sans-serif'});
      const label = document.createElement('span');
      label.textContent = text('页面已有更新', 'An update is available');
      label.style.flex = '1';
      const load = document.createElement('button');
      load.textContent = text('载入更新', 'Reload');
      load.type = 'button';
      load.addEventListener('click', () => {
        const documents = [document];
        let inaccessibleFrame = false;
        for (const frame of document.querySelectorAll('iframe')) {
          try { if (frame.contentDocument) documents.push(frame.contentDocument); else inaccessibleFrame = true; }
          catch { inaccessibleFrame = true; }
        }
        const draft = inaccessibleFrame || documents.some(doc => [...doc.querySelectorAll('textarea,input:not([type=button]):not([type=submit])')].some(field => String(field.value || '').trim()));
        if (!draft || window.confirm(text('重新载入会清空尚未发送的内容，确认载入更新？', 'Reloading clears unsent content. Load the update?'))) {
          window.location.reload();
        }
      });
      const later = document.createElement('button');
      later.textContent = text('稍后', 'Later');
      later.type = 'button';
      later.addEventListener('click', () => { dismissed = buildId; notice.remove(); notice = null; });
      for (const button of [load, later]) {
        Object.assign(button.style, {border: '0', padding: '8px', borderRadius: '9px',
          background: 'transparent', color: '#fff', cursor: 'pointer', font: 'inherit'});
      }
      notice.append(label, load, later);
      document.body.append(notice);
    } catch {
      // An unavailable development server must not disturb the current work.
    } finally { checking = false; }
  }
  window.addEventListener('focus', check);
  document.addEventListener('visibilitychange', check);
  window.setInterval(check, 30000);
  check();
})();
