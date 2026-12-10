(function (global) {
  'use strict';
  const copy = {
    requirement: [['需求','Requirements'], ['新建需求','New requirement'], ['暂无需求','No requirements yet']],
    automation: [['自动化','Automations'], ['新建自动化','New automation'], ['暂无自动化','No automations yet']],
    plugin: [['插件','Plugins'], ['新建插件','Create plugin'], ['暂无可用于本次对话的已安装插件','No installed plugins for this conversation']],
  };
  function words(pair) { return pair[global.SoduWorkI18n?.getLocale?.() === 'en-US' ? 1 : 0]; }
  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }
  const lines = {
    requirement:'M8 5H5v16h14V5h-3 M9 3h6v4H9z M8 12h8 M8 16h5',
    automation:'M13 2 5 13h6l-1 9 9-13h-7z',
    plugin:'M5 8h4a3 3 0 1 1 6 0h4v5a3 3 0 1 1 0 6H5v-4a3 3 0 1 0 0-6z',
    create:'M12 4v16 M4 12h16',manage:'M4 7h16 M4 12h16 M4 17h16',
    retry:'M19.5 9a8 8 0 1 0 .3 5 M20 3v6h-6',next:'m6 9 6 6 6-6',
  };
  function glyph(key) {
    const ns = 'http://www.w3.org/2000/svg';
    const icon = document.createElementNS(ns,'svg'), path = document.createElementNS(ns,'path');
    icon.setAttribute('viewBox','0 0 24 24'); icon.setAttribute('aria-hidden','true');
    path.setAttribute('d',lines[key]); icon.append(path); return icon;
  }
  function artwork(item) {
    const icons = global.SoduWorkPluginIcon;
    try { return icons?.normalize(icons.source(item)) || ''; }
    catch (_) { return ''; }
  }
  // Keep only the last menu for this composer and target while a user is
  // making consecutive selections. Reopening still checks the live catalog.
  const changeEvents = ['soduwork-data-scope-changed','soduwork:plugins-changed','soduwork-plugin-policy'];
  let recent = new WeakMap();
  for (const name of changeEvents) global.addEventListener(name, () => { recent = new WeakMap(); });
  function mount(root, group, allowed, onClose, scope = '') {
    if (group === 'project') return global.SoduWorkComposerProjects.mount(root,group,allowed,onClose);
    if (!Object.hasOwn(copy,group)) return null;
    const multi = group === 'plugin';
    const [heading, createTitle, empty] = copy[group].map(words);
    const section = element('section','mobile-composer-catalog');
    section.setAttribute('role','dialog');
    section.setAttribute('aria-label',heading);
    section.dataset.catalogGroup = group;
    const header = element('header');
    const dismiss = element('button','mobile-catalog-dismiss','×');
    dismiss.type = 'button';
    dismiss.setAttribute('aria-label',words(['关闭','Close']));
    header.append(element('strong','',heading),dismiss);
    const scroll = element('div','mobile-catalog-scroll');
    const footer = element('footer');
    const itemButtons = new Map();
    const search = element('input','mobile-catalog-search');
    search.type = 'search';
    search.placeholder = words(['搜索','Search']) + ' ' + heading;
    search.setAttribute('aria-label',search.placeholder);
    search.hidden = true;
    section.append(header,search,scroll,footer);
    root.append(section);
    let alive = true, sequence = 0, busy = false, opening = false, next = '', failure = '', rows = [];
    let failedLoad = true, choices = [];
    const session = global.NativeChat?.sessionInfo?.() || {};
    const cacheKey = scope && JSON.stringify([scope, session.adapterId, session.projectId, global.SoduWorkI18n?.getLocale?.()]);
    const previous = cacheKey && recent.get(root)?.[group];
    function remember(data) {
      if (!cacheKey) return;
      const menus = recent.get(root) || {};
      menus[group] = {key:cacheKey,data,time:Date.now()};
      recent.set(root,menus);
    }
    let initialRead, searchTimer;
    let hostSearch = false;
    const valid = () => alive && section.isConnected && allowed();
    const close = () => {
      if (!alive) return;
      alive = false;
      clearTimeout(searchTimer);
      section.remove();
      document.removeEventListener('pointerdown',outside,true);
      document.removeEventListener('keydown',escape,true);
      for (const name of changeEvents) global.removeEventListener(name,invalidate);
      onClose();
    };
    function outside(event) {
      if (!section.contains(event.target) && !event.target.closest?.('.mobile-action-header')) close();
    }
    function escape(event) {
      if (event.key === 'Escape') { event.preventDefault(); close(); }
    }
    function invalidate(event) {
      if (event.type === 'soduwork-data-scope-changed' || multi) close();
    }
    for (const name of changeEvents) global.addEventListener(name,invalidate);
    document.addEventListener('pointerdown',outside,true);
    document.addEventListener('keydown',escape,true);
    dismiss.onclick = close;
    section.addEventListener('click',event => event.stopPropagation());
    function action(slot, title, subtitle, handler, disabled = false, selected = false, artwork = '') {
      const node = element('button','mobile-catalog-row');
      node.type = 'button';
      node.dataset.catalogSlot = slot;
      node.disabled = disabled;
      if (multi && slot === 'item') node.setAttribute('aria-pressed',String(selected));
      const symbol = artwork ? element('img','mobile-catalog-artwork') : glyph(slot === 'item' ? group : slot);
      if (artwork) { symbol.src = artwork; symbol.alt = ''; }
      const lines = element('span','mobile-catalog-copy');
      lines.append(element('strong','',title));
      if (subtitle) lines.append(element('small','',subtitle));
      node.append(symbol,lines);
      if (selected) {
        const check = element('span','mobile-catalog-check','✓');
        check.setAttribute('aria-hidden','true');
        node.append(check);
      }
      node.title = [title,subtitle].filter(Boolean).join(' · ');
      node.onclick = () => {
        if (!valid()) return close();
        if (!node.disabled && !opening) handler();
      };
      return node;
    }
    function message(text) {
      const node = element('p','mobile-catalog-message',text);
      node.dataset.catalogMessage = '';
      node.setAttribute('role','status');
      return node;
    }
    function render() {
      section.setAttribute('aria-busy',String(busy || opening));
      const query = search.value.trim().toLocaleLowerCase();
      const candidates = query && multi ? choices : rows;
      const matches = candidates.filter(item => hostSearch || !query ||
        [item.title,item.subtitle,item.searchText,multi ? item.id : ''].join(' ').toLocaleLowerCase().includes(query));
      search.hidden = rows.length < 7 && !query && !next && !(hostSearch && busy);
      const contents = matches.map(item => {
        let entry = itemButtons.get(item.id);
        if (!entry || ['title','subtitle','disabled','selected','artwork'].some(key => entry.item[key] !== item[key])) {
          entry = {item,node:action('item',item.title,item.subtitle,
            () => void choose('item',item),item.disabled,item.selected,item.artwork)};
          entry.node.dataset.catalogId = item.id;
          if (multi && !item.artwork) global.SoduWorkComposerArt?.decorate(entry.node.firstElementChild,group,item.id,item.title);
          itemButtons.set(item.id,entry);
        }
        entry.node.disabled = Boolean(item.disabled || (!multi && opening));
        return entry.node;
      });
      if (opening && !multi) contents.push(message(words(['正在打开…','Opening…'])));
      if (busy && !rows.length) contents.push(message(words(['正在加载…','Loading…'])));
      else if (failure) {
        contents.push(message(failure));
        if (failedLoad) contents.push(action('retry',words(['重新加载','Retry']),null,() => void load(next)));
      } else if (!matches.length) contents.push(message(query ? words(['当前列表中没有匹配项','No matches in this list']) : empty));
      if (!busy && next && !failure && !(query && multi)) contents.push(action('next',words(['加载更多','Load more']),null,() => void load(next)));
      // Preserve paint, focus and scroll position for rows that did not change.
      for (let index = 0; index < contents.length; index++) {
        const current = scroll.children[index];
        if (current !== contents[index]) scroll.insertBefore(contents[index],current || null);
      }
      while (scroll.children.length > contents.length) scroll.lastElementChild.remove();
      if (!multi) for (const node of footer.children) node.disabled = opening;
    }
    function capabilities(data) {
      const actions = global.SoduWorkMobileComposerActions;
      const chosen = new Set(actions.chosenPlugins().map(item => item.pluginId));
      const project = global.NativeChat?.sessionInfo?.()?.projectId || '';
      return global.ChatPluginMention.normalizeCatalog(data).filter(item => item.installed || item.personal).map(item => {
        const state = global.ChatPluginMention.availability(item,project);
        const label = field => global.ChatPluginMentionModel.displayText(item,field,value => global.SoduWorkI18n?.translateText?.(value) || value);
        const reason = !state.available ? state.label : actions.selectionConflict(item.pluginId);
        const selected = chosen.has(item.pluginId);
        return {id:item.pluginId,title:label('name'),subtitle:reason || label('description') || '',
          searchText:item.searchText,artwork:artwork(item),
          disabled:!selected && Boolean(reason),selected};
      });
    }
    function pageOfChoices(after) {
      const start = Number(after) || 0;
      return {items:choices.slice(start,start + 30),next:start + 30 < choices.length ? String(start + 30) : ''};
    }
    async function load(after = '') {
      const request = ++sequence;
      busy = true; failure = '';
      render();
      try {
        let page;
        if (multi) {
          if (!after) {
            const data = await global.soduWorkAPI.pluginCatalog();
            if (request !== sequence || !valid()) return;
            if (data?.ok === false || !Array.isArray(data?.items)) {
              throw Error(data?.message || words(['插件目录暂不可用','Plugin catalog unavailable']));
            }
            choices = capabilities(data);
            remember(data);
          }
          page = pageOfChoices(after);
        } else {
          const query = hostSearch && search.value.trim();
          page = await global.SoduWorkMobileBridge.call('composerCatalog',{group,...(after ? {after} : {}),...(query ? {query} : {})});
        }
        if (request !== sequence || !valid()) return;
        if (!Array.isArray(page?.items) || page.ok === false) throw Error(page?.message || words(['列表暂不可用','List unavailable']));
        const unique = new Map((after ? rows : []).map(item => [item.id,item]));
        for (const item of page.items) {
          if (item.id && item.title && !unique.has(item.id)) unique.set(item.id,{...item,subtitle:[item.status,item.subtitle].filter(Boolean).join(' · ')});
        }
        rows = [...unique.values()];
        next = page.next || '';
        if (!multi) hostSearch = page.supportsSearch === true;
        if (!multi && !after && !search.value.trim()) remember({items:rows,next});
      } catch (error) {
        if (request === sequence && valid()) {
          if (!after) { recent.delete(root); choices = []; rows = []; next = ''; }
          failure = error.message || words(['加载失败，请重试','Could not load the list']); failedLoad = true;
        }
      } finally {
        if (request === sequence && alive) {
          if (!valid()) close();
          else { busy = false; render(); }
        }
      }
    }
    async function choose(slot,item) {
      opening = true; failure = ''; render();
      try {
        const api = global.SoduWorkMobileComposerActions;
        if (slot === 'item' && busy) {
          // A tap on a warm row must still pass the current permission and target check.
          await initialRead;
          if (!valid()) return;
          const live = (multi ? choices : rows).find(choice => choice.id === item.id);
          if (!live || live.disabled) {
            opening = false;
            if (!failure) failure = live?.subtitle || words(['此项已不可用，请重新选择','This item is no longer available']);
            render();
            return;
          }
        }
        if (slot === 'create' || (multi && slot === 'item')) {
          const selected = slot === 'create'
            ? await api.select('work.' + group + '.create',{preserveDraft:true,allowed:valid})
            : await api.togglePlugin(item.id,valid);
          if (!selected && valid()) throw Error(group === 'plugin'
            ? words(['插件暂不可用，请重新选择','Plugin unavailable. Select again.'])
            : words(['工作动作暂不可用，请重新选择','Work action unavailable. Select again.']));
        } else {
          await global.SoduWorkMobileDrafts?.flush?.();
          if (!valid()) return;
          // Keep the current rows visible until the host presents the detail.
          // The host completes after the user returns, or reports a failed open.
          await (slot === 'manage'
            ? global.SoduWorkMobileBridge.call('resource',{key:'plugins'})
            : global.SoduWorkMobileBridge.call('composerCatalogOpen',{group,id:item.id}));
        }
        if (alive) close();
      } catch (error) {
        if (valid()) {
          failure = error.message || words(['操作未完成，请重试','Could not finish. Try again.']);
          failedLoad = false; opening = false; render();
        } else if (allowed()) global.petSay?.(error.message);
      } finally {
        if (alive && !valid()) close();
      }
    }
    search.oninput = () => {
      if (!hostSearch) return render();
      clearTimeout(searchTimer);
      ++sequence;
      rows = []; next = ''; failure = ''; busy = true;
      render();
      searchTimer = setTimeout(() => { initialRead = load(); },180);
    };
    // Native taps reference the projected DOM node. Keep permanent actions
    // mounted when a catalog request finishes between painting and tapping.
    footer.append(action('create',createTitle,null,() => void choose('create')));
    if (group === 'plugin') footer.append(action('manage',words(['管理插件','Manage plugins']),null,() => void choose('manage')));
    if (previous && previous.key === cacheKey && Date.now() - previous.time < 30000) {
      if (multi) choices = capabilities(previous.data);
      const page = multi ? pageOfChoices('') : previous.data;
      rows = page.items; next = page.next;
    }
    initialRead = load();
    return {close,valid,group};
  }
  global.SoduWorkComposerCatalog = {mount};
})(window);
