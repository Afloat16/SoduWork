(function (global) {
  'use strict';
  const paths = {
    skill:'m12 3 9 5-9 5-9-5z M3 15l9 5 9-5',
    project:'M3 8V6a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8h18',
    config:'M3 7h4m6 0h8M3 17h10m6 0h2 M13 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M19 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
    requirement:'M7 3.5h7.5L19 8v11a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 19V5a1.5 1.5 0 0 1 1.5-1.5z M14 4v5h4.5 M8.5 12.5h7m-7 4h5',
    automation:'M13 2.5 4.5 13h6L10 21.5 20 10h-7.5z',
    plugin:'M9 5.5a2.5 2.5 0 1 1 5 0H19v5a2.5 2.5 0 1 1 0 5v4H5v-5a2.5 2.5 0 0 0 0-5v-4z',
    goal:'M20 12a8 8 0 1 1-8-8m4 8a4 4 0 1 1-4-4m0 4 8-8m-4 0h4v4',
    capability:'M12 2 4 6v6c0 5 4 8 8 10 4-2 8-5 8-10V6z M8 12l3 3 5-6',
    back:'m14 6-6 6 6 6',
    close:'m6 6 12 12M18 6 6 18',
    camera:'M3 7h4l2-3h6l2 3h4v13H3z M15.5 13a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0',
    photo:'M3 4h18v16H3z M3 17l5-5 4 4 4-6 5 7 M9 8h.01',
    file:'M5 3h9l5 5v13H5z M14 3v6h5',
    attach:'m8 14 6-6a2 2 0 0 1 3 3l-8 8a4 4 0 0 1-6-6l9-9a5 5 0 0 1 7 7l-9 9',
    plus:'M12 5v14M5 12h14',
    library:'M3 7h6l2 2h10l-2 10H3z M3 7V5h6l2 2h8v2',
    upload:'M12 16V4m-5 5 5-5 5 5 M4 15v5h16v-5',
  };
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 24 24'); svg.setAttribute('aria-hidden','true');
    const path = document.createElementNS(svg.namespaceURI,'path');
    path.setAttribute('d',paths[name] || paths.file); svg.append(path); return svg;
  }
  function element(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  }
  function button(cls, label, symbol) {
    const node = element('button',cls); node.type = 'button';
    node.setAttribute('aria-label',label);
    if (symbol) node.append(icon(symbol));
    return node;
  }
  function words(zh, en) { return global.SoduWorkI18n?.getLocale?.() === 'en-US' ? en : zh; }

  function mount(root) {
    const input = root.querySelector('#nchatInput'), send = root.querySelector('#nchatSend');
    if (!input || !send) return null;
    const actions = global.SoduWorkComposerQuickActions.forRoot(root);
    const header = element('div','mobile-action-header'), rail = element('div','mobile-action-rail');
    rail.setAttribute('role','group'); rail.setAttribute('aria-label',words('对话快捷操作','Conversation actions'));
    const popup = element('div','mobile-action-menu mobile-attachment-menu'), config = element('div','mobile-config-menu');
    popup.hidden = config.hidden = true; popup.setAttribute('role','menu'); config.setAttribute('role','group');
    const configLabel = words('工作配置','Work settings');
    config.setAttribute('aria-label',configLabel);
    const settings = button('mobile-action-chip mobile-config-trigger',configLabel,'config');
    settings.append(element('span','',configLabel));
    settings.setAttribute('aria-expanded','false');
    const attachLabel = words('添加附件','Add attachment');
    const primary = button('mobile-attach-primary',attachLabel,'plus');
    const secondary = button('mobile-attach-secondary mobile-action-chip',attachLabel,'attach');
    const camera = button('mobile-camera-shortcut',words('相机','Camera'),'camera');
    const sources = element('div','mobile-attachment-sources');
    const recent = element('div','mobile-attachment-recent');
    const recentLabel = words('最近使用','Recently used');
    recent.setAttribute('role','group');recent.setAttribute('aria-label',recentLabel);
    popup.append(sources,recent);
    for (const item of [primary,secondary]) {
      item.setAttribute('aria-haspopup','menu'); item.setAttribute('aria-expanded','false');
    }
    const groups = element('div','mobile-action-groups');
    rail.append(settings,groups); header.append(rail);
    root.prepend(header); root.append(config,camera); root.after(popup); send.before(secondary); send.after(primary);
    const more = root.querySelector('#nchatMore'), oldMenu = root.querySelector('#nchatMorePop');
    // Keep the PC sources and their listeners in the composer. Catalogs can
    // project those existing nodes without exposing the desktop "more" menu.
    if (more) more.tabIndex = -1;
    const bar = element('div','mobile-config-navigation');
    const back = button('mobile-config-back',words('返回工作配置','Back to work settings'),'back');
    const heading = element('strong','',configLabel);
    const dismiss = button('mobile-config-close',words('关闭工作配置','Close work settings'),'close');
    bar.append(back,heading,dismiss);config.prepend(bar);
    const controls = [
      ['.mobile-execution-location','.mobile-execution-location-button','.mobile-location-label',words('执行位置','Location')],
      ['#nchatRuntime','#nchatRuntime','#nchatRuntimeName',words('执行底座','Agent')],
      ['#nchatModel','.nmodel-button','.nmodel-button > span',words('模型','Model')],
    ].flatMap(([hostSelector,controlSelector,valueSelector,title]) => {
      const host = root.querySelector(hostSelector), control = root.querySelector(controlSelector);
      if (!host || !control) return [];
      const row = element('div','mobile-config-row'), label = element('span','mobile-config-label',title);
      const value = element('span','mobile-config-value');
      const siblings = host.id === 'nchatRuntime' ? [root.querySelector('.nchat-runtime-pop'),root.querySelector('#nchatRuntimeAvailability')].filter(Boolean) : [];
      row.append(label,host,...siblings,value); config.append(row);
      row.addEventListener('click', e => {
        if (!e.target.closest('button,[role=menu],[role=dialog],.nmodel-pop') && !control.hidden && !control.disabled && !row.classList.contains('mobile-config-fixed')) control.click();
      });
      const panels = Array.from(row.querySelectorAll('.mobile-execution-menu,.nchat-runtime-pop,.nmodel-pop'));
      return [{row,control,value,title,panels,source:root.querySelector(valueSelector)}];
    });
    root.classList.add('mobile-action-composer');
    let anchor, openKey, lastGroups, lastItems, previousPicked, scheduled = false, destroyed = false;
    const life = new AbortController();
    const listen = (target,type,fn,extra) => target.addEventListener(type,fn,{...extra,signal:life.signal});
    function activePicker() {
      return controls.find(entry => entry.panels.some(panel => !panel.hidden));
    }
    function backToSettings() {
      const current = activePicker();
      if (!current) return;
      if (current.control.disabled) {
        current.control.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      } else current.control.click();
    }
    function close(restore = false) {
      if (openKey === 'config') backToSettings();
      if (anchor) {
        anchor.setAttribute('aria-expanded','false');
        if (restore && anchor.isConnected) anchor.focus({preventScroll:true});
      }
      const attachmentsWereOpen = openKey === 'attachments';
      popup.hidden = config.hidden = true; anchor = null; openKey = ''; lastItems = '';
      if (attachmentsWereOpen) actions.resetAttachments?.();
    }
    function placeConfig() {
      const r = root.getBoundingClientRect(), width = Math.min(340,r.width,global.innerWidth - 20);
      const top = header.getBoundingClientRect().top;
      const left = Math.max(10,Math.min(r.left,global.innerWidth-width-10));
      config.style.setProperty('--config-width',width+'px');
      config.style.setProperty('--config-left',left+'px');
      config.style.setProperty('--config-bottom',Math.max(8,global.innerHeight-top+6)+'px');
      config.style.setProperty('--config-space',Math.max(96,top-16)+'px');
    }
    function show(key, trigger) {
      actions.close?.();
      const wasOpen = anchor === trigger; close();
      if (wasOpen) return;
      anchor = trigger; openKey = key; anchor.setAttribute('aria-expanded','true');
      const menu = key === 'config' ? config : popup;
      menu.hidden = false;
      if (menu === popup) paintMenu();
      if (key === 'config') {placeConfig();paint();}
    }
    function invoke(id, source) {
      if (source) {
        const rect = source.getBoundingClientRect();
        Promise.resolve(actions.activate(id,{doc:document,rect})).catch(error => global.petSay?.(error.message));
        return;
      }
      close();
      try {Promise.resolve(actions.activate(id)).catch(error => global.petSay?.(error.message));}
      catch (error) {global.petSay?.(error.message);}
    }
    function paintMenu() {
      const options = actions.attachments();
      if (!options.length || !anchor?.isConnected || anchor.hidden || anchor.disabled) {close();return;}
      const photos = actions.recentPhotos?.() || [];
      const signature = JSON.stringify([options,photos.map(photo => [photo.id,photo.label])]);
      if (signature === lastItems) return;
      lastItems = signature;
      popup.setAttribute('aria-label',anchor.getAttribute('aria-label'));
      sources.replaceChildren(...options.map(item => {
        const row = button('mobile-action-choice',item.label,item.slot === 'photo' ? 'photo' : item.icon || item.slot);
        row.dataset.actionId = item.id; row.setAttribute('role','menuitem');
        row.append(element('span','',item.label)); row.disabled = item.disabled === true;
        // The desktop's document listener closes menus on outside clicks.
        // This click deliberately opens a real, independently bound picker.
        row.onclick = event => {event.stopPropagation();invoke(item.id,row);}; return row;
      }));
      recent.hidden = !photos.length;
      recent.replaceChildren();
      if (photos.length) {
        const photosRail = element('div','mobile-recent-photos');
        for (const photo of photos) {
          const item = button('mobile-recent-photo',photo.label);
          item.setAttribute('role','menuitem');
          const thumbnail = element('img');thumbnail.src = photo.thumbnail;thumbnail.alt = '';
          item.append(thumbnail);
          item.onclick = event => {event.stopPropagation();invoke(photo.id);};
          photosRail.append(item);
        }
        recent.append(element('span','mobile-recent-caption',recentLabel),photosRail);
      }
    }
    function paint() {
      scheduled = false; if (destroyed || !root.isConnected) return;
      const list = actions.list().filter(item =>
        item.slot === 'picked' ||
        (item.slot === 'list' && ['project','skill','plugin','requirement','automation'].includes(item.group)) ||
        (item.slot === 'direct' && ['goal','capability'].includes(item.group)));
      const signature = JSON.stringify(list);
      if (signature !== lastGroups) {
        lastGroups = signature;
        groups.replaceChildren(...list.map(action => {
          const label = action.slot === 'list' ? action.groupLabel || action.label : action.label;
          const chip = button('mobile-action-chip',label,action.icon || action.group);
          chip.dataset.quickGroup = action.group;
          if (action.selected) chip.setAttribute('aria-pressed','true');
          if (action.slot === 'picked') {
            chip.dataset.selection = action.id;
            if (action.hint) chip.setAttribute('aria-label',action.hint);
            const origin = actions.selections().find(item => item.row.id === action.id)?.chip;
            const artwork = origin?.querySelector('i img');
            if (artwork) {
              const img = artwork.cloneNode(false);
              img.alt = ''; img.className = 'mobile-picked-artwork';
              chip.firstChild.replaceWith(img);
            } else global.SoduWorkComposerArt.decorate(chip.firstChild,action.icon,action.identity,action.label);
          }
          chip.append(element('span','',label));
          chip.disabled = action.disabled === true;
          if (action.slot === 'list') chip.setAttribute('aria-haspopup','dialog');
          chip.onclick = event => {
            event.stopPropagation();
            invoke(action.id);
          };
          return chip;
        }));
      }
      const picked = list.filter(item => item.slot === 'picked');
      const nextPicked = new Set(picked.map(item => item.icon + '\u0000' + item.identity));
      if (previousPicked) {
        const added = picked.find(item => !previousPicked.has(item.icon + '\u0000' + item.identity));
        if (added) groups.querySelector('[data-selection="' + added.id + '"]')?.scrollIntoView?.({block:'nearest',inline:'center'});
      }
      previousPicked = nextPicked;
      root.classList.toggle('mobile-selection-in-rail',Boolean(picked.length));
      const currentPicker = config.hidden ? null : activePicker();
      config.classList.toggle('mobile-config-detail',Boolean(currentPicker));
      back.hidden = !currentPicker;
      const title = currentPicker?.title || configLabel;
      if (heading.textContent !== title) heading.textContent = title;
      for (const {row,control,source,value,title} of controls) {
        const text = source?.textContent.trim() || '';
        // An open picker may temporarily disable its trigger while loading. It
        // still needs the real trigger rectangle to position its second menu.
        const fixed = control.hidden || global.getComputedStyle(control).display === 'none';
        row.classList.toggle('mobile-config-fixed',fixed);
        const displayed = text || words('未选择','Not selected');
        if (value.textContent !== displayed) value.textContent = displayed;
        row.title = title + ' · ' + displayed;
      }
      settings.hidden = !controls.length;
      const hasPayload = Boolean(input.value.trim() || root.querySelector('#nchatAtts .catt-item,.nplugin-strip .nplugin-chip'));
      const stopping = send.classList.contains('stop');
      const attachmentOptions = actions.attachments();
      const mayAttach = attachmentOptions.some(item => !item.disabled);
      const showSend = hasPayload || stopping || !mayAttach;
      camera.hidden = showSend || !attachmentOptions.some(item => item.slot === 'camera' && !item.disabled);
      root.classList.toggle('mobile-has-send',showSend);
      primary.hidden = showSend; secondary.hidden = !hasPayload || !mayAttach;
      if (!popup.hidden) paintMenu();
    }
    function refresh() {if (!scheduled && !destroyed) {scheduled = true;global.queueMicrotask(paint);}}
    listen(settings,'click',() => show('config',settings));
    listen(back,'click',event => {event.stopPropagation();backToSettings();});
    listen(dismiss,'click',event => {event.stopPropagation();close(true);});
    listen(camera,'click',event => {
      event.stopPropagation();
      const item = actions.attachments().find(option => option.slot === 'camera' && !option.disabled);
      if (item) invoke(item.id,camera);
    });
    for (const item of [primary,secondary]) listen(item,'click',() => {actions.resetAttachments?.();show('attachments',item);});
    listen(input,'input',refresh); listen(input,'change',refresh);
    listen(global,'soduwork:composer-selection',refresh);
    listen(global,'soduwork-composer-project-changed',refresh);
    listen(global,'soduwork:recent-photos',refresh);
    listen(global,'soduwork:attachment-sources',refresh);
    let touch;
    listen(popup,'touchstart',e => {touch = e.touches.length === 1 ? e.touches[0] : null;},{passive:true});
    listen(popup,'touchend',e => {
      const end = e.changedTouches[0],start = touch;
      touch = null;
      if (!start || !end || start.clientY-end.clientY < 52 ||
          Math.abs(end.clientX-start.clientX) >= start.clientY-end.clientY) return;
      const photo = actions.attachments().find(item => item.slot === 'photo' && !item.disabled);
      const tile = photo && sources.querySelector('[data-action-id="'+photo.id+'"]');
      if (tile) {e.preventDefault();invoke(photo.id,tile);}
    },{passive:false});
    listen(document,'pointerdown',e => {if (anchor && !anchor.contains(e.target) && !popup.contains(e.target) && !config.contains(e.target)) close();}, {capture:true});
    listen(document,'keydown',e => {
      if (!anchor) return;
      if (e.key === 'Escape') {if (openKey === 'config' && activePicker()) return;e.preventDefault();close(true);return;}
      if (popup.hidden || !['ArrowDown','ArrowUp','Home','End'].includes(e.key)) return;
      const items = Array.from(popup.querySelectorAll('button:not(:disabled)')); if (!items.length) return;
      e.preventDefault();
      const index = items.indexOf(document.activeElement);
      items[e.key === 'Home' ? 0 : e.key === 'End' ? items.length-1 : (index+(e.key==='ArrowUp'?-1:1)+items.length)%items.length].focus();
    });
    listen(global,'resize',() => {if (!config.hidden) placeConfig();});
    const observer = new MutationObserver(refresh);
    for (const node of [send,input,more,oldMenu,...controls.flatMap(entry => [entry.control,...entry.panels]),
      root.querySelector('#nchatAtts'),root.querySelector('.nplugin-strip')].filter(Boolean)) {
      observer.observe(node,{subtree:true,childList:true,characterData:true,attributes:true,
        attributeFilter:['class','disabled','hidden','aria-pressed']});
    }
    paint();
    return () => {
      destroyed = true;
      observer.disconnect();
      life.abort();
      popup.remove();
    };
  }
  function start() {
    const host = document.getElementById('cpChat'); let root, dispose;
    const update = () => {
      if (root?.isConnected) return;
      dispose?.(); root = host.querySelector('.nbox.work-composer'); dispose = root && mount(root);
    };
    update();
    const observer = new MutationObserver(update); observer.observe(host,{childList:true,subtree:true});
    global.addEventListener('pagehide',() => {observer.disconnect();dispose?.();}, {once:true});
  }
  global.SoduWorkWebComposerActions = {start};
})(window);
