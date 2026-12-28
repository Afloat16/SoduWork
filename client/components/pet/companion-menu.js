/* The companion borrows the desktop overlay's context menu while open. */
(function (global) {
  'use strict';

  const icons = {
    settings: 'M9.5 4.5 10 2h4l.5 2.5 2.5 1.4 2.4-.8 2 3.5-1.9 1.7v3.4l1.9 1.7-2 3.5-2.4-.8-2.5 1.4L14 22h-4l-.5-2.5L7 18.1l-2.4.8-2-3.5 1.9-1.7v-3.4L2.6 8.6l2-3.5 2.4.8Z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0',
    hide: 'M3 3l18 18 M9.5 5.3A12 12 0 0 1 22 12a16 16 0 0 1-3.1 4 M6.3 6.4A16 16 0 0 0 2 12c4 7.4 10.5 9 15.6 5.6 M9.6 9.6a3.4 3.4 0 0 0 4.8 4.8',
  };
  const translate = text => global.SoduWorkI18n?.translateText(text) || text;
  let active = null;

  function close() {
    if (!active) return;
    const { menu, controller, items } = active;
    active = null;
    controller.abort();
    menu.classList.remove('companion-context');
    menu.removeAttribute('role');
    menu.removeAttribute('aria-label');
    menu.style.maxWidth = menu.style.maxHeight = '';
    // A text selection can hand the shared surface back to the Copy menu.
    if (menu.firstElementChild !== items[0]) return;
    menu.classList.remove('show');
    menu.replaceChildren();
    global.requestOverlayShapeSync?.(0);
  }

  function item(action, label, run, signal) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'sw-btn ctx-item';
    button.dataset.companionAction = action;
    button.setAttribute('role', 'menuitem');
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('class', 'ico');
    icon.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(icon.namespaceURI, 'path');
    path.setAttribute('d', icons[action]);
    icon.append(path);
    button.append(icon, translate(label));
    button.addEventListener('click', event => {
      event.stopPropagation();
      close();
      run();
    }, { signal });
    return button;
  }

  function position(start, length, anchor, size) {
    // Touch the click point even when flipped. A transparent gap can put the
    // pointer back over a work window and dismiss the menu before selection.
    const margin = Math.min(6, length / 4);
    const end = start + length - margin;
    const desired = anchor + size > end ? anchor - size + 3 : anchor - 3;
    return Math.round(Math.max(start + margin, Math.min(desired, end - size))) + 'px';
  }

  function open(event) {
    const menu = document.getElementById('ctxMenu');
    if (!menu || !cfg.petVisible) return;
    close();
    if (menu.classList.contains('show')) global.hideCtx?.();
    global.closeDockMore?.();
    const { clientX: x, clientY: y } = event;
    const area = global.getOverlayVisibleDisplay
      ? global.getOverlayVisibleDisplay(x, y, 1, 1)?.workArea
      : { x: 0, y: 0, width: global.innerWidth, height: global.innerHeight };
    if (!area) return;

    const controller = new AbortController();
    const { signal } = controller;
    const items = [
      item('settings', '设置', () => {
        if (!global.WinSync?.routeToWorkWindow('companions')) global.openSettingsEntry?.();
      }, signal),
      item('hide', '隐藏桌面伙伴', () => {
        cfg.petVisible = false;
        saveCfg('petVisible');
        applyPetVisible();
      }, signal),
    ];
    active = { menu, controller, items };
    menu.replaceChildren(...items);
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', translate('桌面伙伴'));
    menu.classList.add('companion-context', 'show');
    menu.style.maxWidth = Math.max(1, area.width - 12) + 'px';
    menu.style.maxHeight = Math.max(1, area.height - 12) + 'px';
    const rect = menu.getBoundingClientRect();
    menu.style.left = position(area.x, area.width, x, rect.width);
    menu.style.top = position(area.y, area.height, y, rect.height);
    global.requestOverlayShapeSync?.(0);

    document.addEventListener('pointerdown', e => {
      if (!menu.contains(e.target)) close();
    }, { capture: true, signal });
    document.addEventListener('keydown', e => {
      if (e.key === 'Tab') return close();
      if (e.key === 'Escape') {
        e.preventDefault();
        return close();
      }
      const index = items.indexOf(document.activeElement);
      const move = { ArrowDown: (index + 1) % items.length, ArrowUp: index <= 0 ? items.length - 1 : index - 1,
        Home: 0, End: items.length - 1 };
      if (!Object.hasOwn(move, e.key)) return;
      e.preventDefault();
      items[move[e.key]].focus({ preventScroll: true });
    }, { capture: true, signal });
    for (const name of ['blur', 'resize', 'overlay-displays-changed']) global.addEventListener(name, close, { signal });
  }

  global.CompanionMenu = Object.freeze({ open, close });
})(window);
