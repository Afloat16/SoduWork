/* Global style, independent of skin choice. The first-look flag is local to
   this release of the artwork, not to every application version or window. */
(function (global) {
  'use strict';
  const root = document.documentElement;
  if (root.dataset.deskPanel !== 'workspace') return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const workspace = global.__deskPanel === 'workspace';
  const t = text => global.SoduWorkI18n?.t(text, text) || text;
  const motion = document.getElementById('titlebarMotion');
  const previewKey = 'soduwork.skin-flow.previewed';
  let ready = false, active = true, limited = false, pending, intro, done;
  let previewRequested = false, previewOwner;
  const foreground = () => active && document.hasFocus() && !document.hidden &&
    !root.classList.contains('soduwork-auth-pending') &&
    !global.ClientAuth?.isLoginReloadPending?.();

  function ownerKey() {
    const user = global.ClientAuth?.snapshot()?.user;
    const hub = global.SoduWorkAPI?.hubBase?.();
    return user?.id && hub ? 'soduwork.skin-flow.v2:' + JSON.stringify([hub, user.id]) : null;
  }

  function paint() {
    const id = currentSkinId();
    const style = intro ? 'flow' : currentVisualStyle();
    const enabled = cfg.titlebarMotion !== false;
    const flow = style === 'flow' && !!SkinArt.source(id, 'hero');
    root.toggleAttribute('data-flow-visible', flow);
    _syncSeg('visualStyleSeg', 'style', style);
    motion.checked = style === 'flow' && enabled && !reduced.matches && !limited;
    motion.disabled = style !== 'flow' || reduced.matches || limited;
    root.toggleAttribute('data-flow-running', flow && enabled && !limited && !reduced.matches);
    root.toggleAttribute('data-flow-paused', !foreground());
    if (flow && root.dataset.flowSkin !== id) root.dataset.flowSkin = id;
    else if (!flow) delete root.dataset.flowSkin;
  }

  function finish() {
    if (!intro) return;
    clearTimeout(intro.timer);
    intro.notice.remove();
    intro = null;
    root.removeAttribute('data-flow-intro');
    paint();
  }

  function interrupt() {
    // Startup dialogs or a focus change can interrupt the ribbon before the prompt.
    if (intro.notice.hidden) done = null;
    finish();
  }

  function saveStyle(style, explicit = false) {
    if (cfg.visualStyle === style) return;
    cfg.visualStyle = style;
    if (explicit) saveCfg('visualStyle');
    else saveCfg();
  }

  function needsGuide(key) {
    if (key === previewOwner) return true;
    try { return !localStorage.getItem(key) && !global.sessionStorage.getItem(key); } catch { return false; }
  }

  function keepFlow(key) {
    if (key !== previewOwner) {
      try { localStorage.setItem(key, '1'); } catch { return; }
    }
    saveStyle('flow');
  }

  function present(key) {
    const notice = document.createElement('aside');
    notice.className = 'skin-flow-guide';
    notice.setAttribute('role', 'region');
    notice.setAttribute('aria-label', t('视觉风格'));
    notice.hidden = true;
    const label = document.createElement('span');
    label.setAttribute('role', 'status');
    notice.append(label);
    function action(text, handler, primary) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = primary ? 'sw-btn sw-btn-primary' : 'sw-btn sw-btn-subtle';
      button.textContent = t(text);
      button.onclick = handler;
      notice.append(button);
      return button;
    }
    function choose(style) {
      if (ownerKey() !== key) return finish();
      saveStyle(style, true);
      finish();
    }
    action('保留', () => choose('flow'), true).title = t('保留流光');
    action('取消', () => choose('minimal')).title = t('极简');
    const settings = action('外观设置', () => { finish(); global.WorkspaceHost.open('skin'); });
    settings.title = settings.textContent;
    settings.setAttribute('aria-label', settings.title);
    settings.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" ' +
      'stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="5"/>' +
      '<path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5"/></svg>';
    document.body.append(notice);
    intro = { key, notice, view: root.dataset.workspaceView };
    root.setAttribute('data-flow-intro', '');
    paint();
    intro.timer = setTimeout(() => {
      if (blocked() || key !== ownerKey()) return interrupt();
      if (key !== previewOwner) keepFlow(key);
      notice.hidden = false;
      label.textContent = t('喜欢这道流光吗？');
    }, 3900);
  }

  function blocked() {
    if (!foreground() || root.dataset.workspaceView === 'skin') return true;
    const dialog = document.querySelector('dialog[open], #wsSettingsDialog[open]');
    // Onboarding removes its dialog before the queued close event reaches the document.
    dialog?.addEventListener('close', schedule, { once: true });
    return !!dialog;
  }

  function schedule() {
    clearTimeout(pending?.timer);
    pending = null;
    if (!ready || intro || !foreground()) return;
    const key = ownerKey();
    if (!key || done === key) return;
    // Motion IPC repeats on focus and every login reload. Reserve the source
    // preview for the first authenticated document, even if a dialog delays it.
    if (previewRequested && previewOwner === undefined) {
      try {
        const previous = global.sessionStorage.getItem(previewKey);
        if (!previous) global.sessionStorage.setItem(previewKey, key);
        previewOwner = previous ? null : key;
        if (previous === key) { done = key; return; }
      } catch { previewOwner = null; }
    }
    if (blocked()) return;
    // Give account restore, the first-run wizard and legal notices priority.
    pending = { key, view: root.dataset.workspaceView };
    pending.timer = setTimeout(() => {
      pending = null;
      if (key !== ownerKey() || blocked() || intro) return;
      done = key;
      if (needsGuide(key)) present(key);
    }, 900);
  }

  function sync() {
    // Leaving the initial view accepts the glow, even during the startup delay.
    const guide = intro || pending;
    if (guide?.view && guide.view !== root.dataset.workspaceView && guide.key === ownerKey()) {
      done = guide.key;
      if (intro || needsGuide(guide.key)) keepFlow(guide.key);
      finish();
    } else if (intro && (intro.key !== ownerKey() || (intro.notice.hidden && blocked()))) {
      interrupt();
    }
    paint();
    schedule();
  }

  // A choice in Appearance during startup takes precedence over a pending guide.
  function styleChosen() {
    const key = ownerKey();
    if (key) {
      done = key;
      // A preview choice persists across login reloads without consuming the first look.
      try { (key === previewOwner ? global.sessionStorage : localStorage).setItem(key, '1'); }
      catch { /* Keep the session choice. */ }
    }
    sync();
  }

  global.SkinFlow = { sync, styleChosen };
  reduced.addEventListener('change', sync);
  if (!workspace) return;
  global.soduWorkAPI?.onWorkspaceMotion?.(state => {
    previewRequested = state.previewFlow === true;
    active = state.active;
    limited = state.limited;
    sync();
  });
  global.addEventListener('soduwork-workspace-ready', () => { ready = true; sync(); });
  for (const name of ['focus','blur','soduwork-device-auth','soduwork-data-scope-changed',
    'soduwork-client-auth-required','soduwork-personalization-changed']) global.addEventListener(name, sync);
  document.addEventListener('visibilitychange', sync);
  document.addEventListener('toggle', event => {
    if (event.target.matches?.('dialog')) sync();
  }, true);
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !event.defaultPrevented && !blocked()) finish(); });
  new MutationObserver(sync).observe(root, { attributes:true, attributeFilter:['class','data-workspace-view'] });
})(window);
