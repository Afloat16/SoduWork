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
  let ready = false, active = true, limited = false, preview = false, pending, intro, done;
  // Device motion limits affect playback, not whether the user can see the guide.
  const eligible = () => preview || (currentSkinId() === 'soduwork-logo' &&
    !cfg.visualStyle && cfg.titlebarMotion !== false);
  const foreground = () => active && document.hasFocus() && !document.hidden &&
    !root.classList.contains('soduwork-auth-pending');

  function ownerKey() {
    const user = global.ClientAuth?.snapshot()?.user;
    const hub = global.SoduWorkAPI?.hubBase?.();
    return user?.id && hub ? 'soduwork.skin-flow.v1:' + JSON.stringify([hub, user.id]) : null;
  }

  function paint() {
    // Preview only the ribbon. Never switch the saved skin, pet or palette.
    const id = intro ? 'soduwork-logo' : currentSkinId();
    const style = currentVisualStyle();
    const enabled = cfg.titlebarMotion !== false;
    const flow = (style === 'flow' || intro) && SkinArt.source(id, 'hero');
    root.toggleAttribute('data-flow-visible', !!flow && (!intro || intro.show));
    _syncSeg('visualStyleSeg', 'style', style);
    motion.checked = style === 'flow' && enabled && !reduced.matches && !limited;
    motion.disabled = style !== 'flow' || reduced.matches || limited;
    root.toggleAttribute('data-flow-running', !!flow && !intro?.faded &&
      (enabled || !!intro) && !limited && !reduced.matches);
    root.toggleAttribute('data-flow-paused', !foreground());
    if (flow && root.dataset.flowSkin !== id) root.dataset.flowSkin = id;
    else if (!flow) delete root.dataset.flowSkin;
  }

  function finish() {
    if (!intro) return;
    for (const timer of intro.timers) clearTimeout(timer);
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
    action('保留流光', () => {
      if (ownerKey() !== key) return finish();
      cfg.visualStyle = 'flow';
      finish();
      saveCfg();
    }, true);
    action('外观设置', () => { finish(); global.WorkspaceHost.open('skin'); });
    const close = action('关闭', finish);
    close.setAttribute('aria-label', t('关闭'));
    close.textContent = '×';
    document.body.append(notice);
    intro = { key, notice, show: true, timers: [] };
    root.setAttribute('data-flow-intro', '');
    paint();
    const guideDelay = 3900, guideDuration = 10000;
    intro.timers.push(setTimeout(() => {
      if (blocked() || key !== ownerKey()) return interrupt();
      if (!preview) {
        try { localStorage.setItem(key, '1'); } catch { return finish(); }
      }
      notice.hidden = false;
      label.textContent = t('喜欢这道流光吗？');
    }, guideDelay), setTimeout(() => {
      if (currentVisualStyle() !== 'flow') intro.show = false;
      paint();
    }, 6300), setTimeout(() => {
      intro.faded = !intro.show;
      paint();
    }, 8000), setTimeout(() => {
      if (!notice.matches(':hover,:focus-within')) finish();
      else {
        const leave = () => { if (intro?.notice === notice && !notice.matches(':hover,:focus-within')) finish(); };
        notice.onmouseleave = leave;
        notice.onfocusout = () => setTimeout(leave, 0);
      }
    }, guideDelay + guideDuration));
  }

  function blocked() {
    return !foreground() || root.dataset.workspaceView === 'skin' ||
      document.querySelector('dialog[open], #wsSettingsDialog[open]');
  }

  function schedule() {
    clearTimeout(pending);
    if (!ready || intro || blocked()) return;
    const key = ownerKey();
    if (!key || done === key) return;
    // Give account restore, the first-run wizard and legal notices priority.
    pending = setTimeout(() => {
      if (key !== ownerKey() || blocked() || intro) return;
      done = key;
      if (preview) return present(key);
      try {
        if (localStorage.getItem(key)) return;
        if (!eligible()) { localStorage.setItem(key, '1'); return; }
      } catch { return; }
      present(key);
    }, 900);
  }

  function sync() {
    if (intro && (intro.key !== ownerKey() || !eligible() || blocked())) interrupt();
    paint();
    schedule();
  }

  global.SkinFlow = { sync };
  reduced.addEventListener('change', sync);
  if (!workspace) return;
  global.soduWorkAPI?.onWorkspaceMotion?.(state => {
    preview = state.previewFlow === true;
    active = state.active;
    limited = state.limited;
    sync();
  });
  global.addEventListener('soduwork-workspace-ready', () => { ready = true; sync(); });
  for (const name of ['focus','blur','soduwork-device-auth','soduwork-data-scope-changed',
    'soduwork-client-auth-required','soduwork-personalization-changed']) global.addEventListener(name, sync);
  document.addEventListener('visibilitychange', sync);
  document.addEventListener('close', schedule, true);
  document.addEventListener('toggle', event => {
    if (event.target.matches?.('dialog')) sync();
  }, true);
  document.addEventListener('keydown', event => { if (event.key === 'Escape') finish(); });
  new MutationObserver(sync).observe(root, { attributes:true, attributeFilter:['class','data-workspace-view'] });
})(window);
