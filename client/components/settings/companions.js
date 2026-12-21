/* Workspace-only picker. Preview actions never touch the live overlay or work state. */
(function (host) {
  'use strict';
  const groups = { still: '桌角小星球', animal: '萌宠事务所', assistant: '搭子工作室' };
  const states = {
    ready: ['待命', '待命'], working: ['工作中', '工作中'],
    resting: ['companion.resting', '休息'], complete: ['companion.done', '完成']
  };
  const root = document.getElementById('companionsPanel');
  if (!root) return;
  const catalog = root.querySelector('.companions-catalog');
  const model = root.querySelector('.companion-model');
  const controls = root.querySelector('.companion-states');
  const tabs = [...root.querySelectorAll('[data-companion-tab]')];
  const behaviorPanel = document.getElementById('companionBehavior');
  const follow = root.querySelectorAll('[data-companion-follow]');
  const switches = {
    enabled: document.getElementById('companionEnabled'),
    click: document.getElementById('companionClick'),
    idle: document.getElementById('companionIdle')
  };
  const delay = document.getElementById('companionIdleMinutes');
  const idleDetails = document.getElementById('companionIdleDetails');
  const flow = document.getElementById('companionIdleFlow');
  const previewStatus = document.getElementById('companionPreviewStatus');
  const tryHint = document.getElementById('companionTryHint');
  const sleepButton = document.getElementById('companionTrySleep');
  const cards = new Map();
  let behavior = null;
  let preview = null;
  let finishTimer;
  let selectedId = '';
  let state = 'ready';
  let demoPhase = 'ready';

  function element(tag, className, text) {
    const el = document.createElement(tag);
    el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function renderCatalog() {
    const items = CompanionRegistry.list();
    for (const [group, title] of Object.entries(groups)) {
      const rows = items.filter(item => item.group === group);
      if (!rows.length) continue;
      const section = element('section', 'companion-group');
      section.dataset.group = group;
      const heading = element('h2', 'companion-heading', SoduWorkI18n.translateText(title));
      heading.id = 'companionGroup-' + group;
      heading.append(element('span', 'companion-count', SoduWorkI18n.t('companion.count', '{count} 款', { count: rows.length })));
      section.setAttribute('aria-labelledby', heading.id);
      const grid = element('div', 'companion-grid');
      section.append(heading, grid);
      catalog.append(section);
      for (const item of rows) {
        const button = element('button', 'companion-card');
        button.type = 'button';
        button.dataset.companionId = item.id;
        const art = element('span', 'companion-art');
        art.setAttribute('aria-hidden', 'true');
        button.append(art, element('span', 'companion-label', SoduWorkI18n.translateText(item.name)));
        grid.append(button);
        const thumbnail = CompanionRegistry.mount(art, item.id, { preview: true, thumbnail: true });
        cards.set(item.id, { button, thumbnail });
        button.addEventListener('click', () => applyPetStyle(item.id));
      }
    }
    for (const [id, [key, label]] of Object.entries(states)) {
      const button = element('button', 'companion-state', SoduWorkI18n.t(key, label));
      button.type = 'button';
      button.dataset.previewState = id;
      button.addEventListener('click', () => showState(id));
      controls.append(button);
    }
  }

  function markState(next) {
    state = next;
    for (const button of controls.children) {
      button.setAttribute('aria-pressed', String(button.dataset.previewState === state));
    }
  }

  function showState(next) {
    clearTimeout(finishTimer);
    behavior?.wake();
    markState(next);
    preview?.setState(state);
    if (state === 'complete') finishTimer = setTimeout(() => showState('ready'), 2600);
  }

  function selectTab(tab, redraw = true) {
    if (tab.hidden) return;
    const interactive = tab.dataset.companionTab === 'behavior';
    if (interactive === catalog.hidden) return;
    for (const button of tabs) {
      button.setAttribute('aria-selected', String(button === tab));
      button.tabIndex = button === tab ? 0 : -1;
    }
    catalog.hidden = interactive;
    behaviorPanel.hidden = !interactive;
    root.querySelector('.companions-body').scrollTop = 0;
    showState('ready');
    if (redraw) refresh();
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', event => {
      const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (next == null || tabs[1].hidden) return;
      event.preventDefault();
      const target = tabs[(next + tabs.length) % tabs.length];
      selectTab(target);
      target.focus();
    });
  });
  for (const [key, input] of Object.entries(switches)) {
    input.addEventListener('change', () => applyCompanionBehavior({ [key]: input.checked }));
  }
  for (const button of follow) {
    button.addEventListener('click', () => applyCompanionBehavior({ follow: button.dataset.companionFollow }));
  }
  delay.addEventListener('change', () => applyCompanionBehavior({ idleMinutes: Number(delay.value) }));
  sleepButton.addEventListener('click', () => behavior?.toggleSleep());

  function updatePreview(inDemo, phase = 'ready') {
    demoPhase = phase;
    if (!inDemo && state === 'resting' && preview?.state === 'ready') markState('ready');
    const label = { ready: '待命', resting: '坐下休息', sleep: '打盹' }[phase];
    previewStatus.textContent = behaviorPanel.hidden
      ? SoduWorkI18n.translateText('正在使用')
      : SoduWorkI18n.t('companion.previewState', '互动预览 · {state}', { state: SoduWorkI18n.translateText(label) });
    sleepButton.textContent = SoduWorkI18n.translateText(inDemo ? '唤醒' : '试试打盹');
    flow.dataset.current = phase;
  }

  function syncIdle(item, prefs) {
    delay.value = String(prefs.idleMinutes);
    delay.disabled = !prefs.enabled || !prefs.idle;
    if (behaviorPanel.hidden) return;
    idleDetails.hidden = delay.disabled;
    const hint = prefs.enabled && prefs.idle ? '没有工作或待办时，电脑持续空闲才会开始休息。' : '伙伴会保持待命，不会自动坐下或打盹。';
    document.getElementById('companionIdleHint').textContent = SoduWorkI18n.translateText(hint);
    if (idleDetails.hidden) return;
    // The locally bundled pose strip is shared with reduced-motion fallback.
    // One renderer remains active even when all three stages are illustrated.
    for (const img of flow.querySelectorAll('img')) {
      if (img.getAttribute('src') !== item.poses) img.src = item.poses;
    }
    flow.style.setProperty('--pose-ratio', String(item.width / item.height));
    document.getElementById('companionUntilRest').textContent =
      SoduWorkI18n.t('companion.afterMinutes', '{count} 分钟后', { count: prefs.idleMinutes });
    document.getElementById('companionUntilSleep').textContent =
      SoduWorkI18n.t('companion.afterSeconds', '{count} 秒后', { count: CompanionBehavior.restSeconds });
  }

  function syncBehavior(item) {
    const dynamic = item.renderer !== 'static';
    // A synced style may change while the behavior tab is open. Restore
    // the catalogue before hiding the tab list and leave preferences intact.
    if (!dynamic && !behaviorPanel.hidden) selectTab(tabs[0], false);
    tabs[1].hidden = !dynamic;
    root.querySelector('.companion-tabs').hidden = !dynamic;
    const prefs = CompanionBehavior.preferences(cfg);
    document.getElementById('companionsHint').textContent = SoduWorkI18n.translateText(
      behaviorPanel.hidden ? '选择悬浮球或动态助手' : '设置伙伴的互动方式'
    );
    for (const [key, input] of Object.entries(switches)) {
      input.checked = prefs[key];
      input.disabled = key !== 'enabled' && !prefs.enabled;
    }
    for (const button of follow) {
      button.setAttribute('aria-pressed', String(button.dataset.companionFollow === prefs.follow));
      button.disabled = !prefs.enabled;
    }
    syncIdle(item, prefs);

    const interactive = dynamic && prefs.enabled;
    const gaze = interactive && prefs.follow === 'gaze';
    const click = interactive && prefs.click;
    // A native disabled button also blocks pointer events on some platforms.
    model.setAttribute('aria-disabled', String(!click));
    model.tabIndex = click ? 0 : -1;
    root.querySelector('.companion-actions').hidden = !dynamic || !behaviorPanel.hidden;
    sleepButton.hidden = behaviorPanel.hidden || !interactive || !prefs.idle;
    let hint = '';
    if (!interactive) hint = '开启互动后，可以在这里试一试。';
    else if (gaze && click) hint = '在伙伴身上移动鼠标，试试单击和连点。';
    else if (gaze) hint = '在伙伴身上移动鼠标，看看它的反应。';
    else if (click) hint = '试试单击和连点，看看伙伴的反应。';
    tryHint.hidden = behaviorPanel.hidden || !hint;
    tryHint.textContent = SoduWorkI18n.translateText(hint);
  }

  function releasePreview() {
    clearTimeout(finishTimer);
    behavior?.dispose();
    behavior = null;
    preview?.dispose();
    preview = null;
    model.replaceChildren();
  }

  function refresh() {
    if (root.hidden || document.hidden) return;
    const initial = !cards.size;
    if (initial) renderCatalog();
    const item = CompanionRegistry.current(cfg);
    document.getElementById('companionVisibleChk').checked = cfg.petVisible === true;
    syncBehavior(item);
    if (selectedId !== item.id) {
      releasePreview();
      selectedId = item.id;
      state = 'ready';
    }
    if (initial || !preview) {
      for (const [id, card] of cards) {
        card.button.setAttribute('aria-pressed', String(id === selectedId));
      }
      document.getElementById('companionName').textContent = SoduWorkI18n.translateText(item.name);
      root.querySelector('.companion-size').textContent = SoduWorkI18n.t('companion.size', '{width} × {height} px', item);
      preview = CompanionRegistry.mount(model, item.id, { preview: true });
      showState(state);
      demoPhase = 'ready';
      if (item.renderer !== 'static') behavior = CompanionBehavior.preview(model, preview, item, cfg, updatePreview);
    } else {
      behavior?.refresh();
    }
    updatePreview(demoPhase !== 'ready', demoPhase);
  }

  function clear() {
    releasePreview();
    for (const card of cards.values()) card.thumbnail?.dispose();
    cards.clear();
    catalog.replaceChildren();
    controls.replaceChildren();
  }

  host.openCompanionSettings = () => {
    root.hidden = false;
    root.classList.add('show');
    refresh();
  };
  host.closeCompanionSettings = () => {
    root.hidden = true;
    root.classList.remove('show');
    clear();
    selectTab(tabs[0]);
    selectedId = '';
  };
  host.refreshCompanionSettings = refresh;
  host.addEventListener('soduwork-locale-change', () => {
    if (!root.hidden) { clear(); refresh(); }
  });
  host.addEventListener('soduwork-config-hydrated', refresh);
  host.addEventListener('soduwork-store-hydrated', refresh);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clear();
    else refresh();
  });
  host.addEventListener('pagehide', clear);
})(globalThis);
