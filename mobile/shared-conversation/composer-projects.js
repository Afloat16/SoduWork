(function (global) {
  'use strict';
  const bridge = (operation, args = {}) =>
    global.SoduWorkMobileBridge.call('composerProjects', {operation, ...args});
  const words = (zh, en) => global.SoduWorkI18n?.getLocale?.() === 'en-US' ? en : zh;
  let current = null, established = false, revision = 0;

  let recent = null;
  function remember(rows) {
    recent = {rows,time:Date.now()};
  }
  function update(value) {
    const next = typeof value?.id === 'string' && typeof value?.title === 'string'
      ? {id:value.id, title:value.title} : null;
    if (next?.id === current?.id && next?.title === current?.title) return;
    current = next;
    global.dispatchEvent(new Event('soduwork-composer-project-changed'));
    global.SoduWorkMobileDrafts?.changed?.();
  }
  function applyList(reply) {
    if (!Array.isArray(reply?.items)) throw Error(words('项目列表暂不可用', 'Projects unavailable'));
    const id = established ? reply.current : current?.id;
    update(reply.items.find(p => p.id === id));
    remember(reply.items);
    return reply.items;
  }
  async function refresh() {
    const version = ++revision;
    const reply = await bridge('list');
    return version === revision ? applyList(reply) : null;
  }
  function initialize(info) {
    ++revision; recent = null;
    established = Boolean(info.taskId);
    update(null);
    if (established) void refresh().catch(() => {});
  }
  global.addEventListener('soduwork-data-scope-changed', () => {
    ++revision; recent = null; established = false; update(null);
  });
  function node(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  }
  function mount(root, group, allowed, onClose) {
    const section = node('section','mobile-composer-catalog');
    section.dataset.catalogGroup = group;
    section.setAttribute('role','dialog');
    const heading = words('选择项目','Choose project');
    section.setAttribute('aria-label',heading);
    const header = node('header');
    const closeButton = node('button','mobile-catalog-dismiss','×');
    closeButton.type = 'button';
    closeButton.setAttribute('aria-label',words('关闭','Close'));
    header.append(node('strong','',heading),closeButton);
    const search = node('input','mobile-catalog-search');
    search.type = 'search'; search.placeholder = words('搜索项目','Search projects');
    search.setAttribute('aria-label',search.placeholder);
    const list = node('div','mobile-catalog-scroll'), footer = node('footer');
    section.append(header,search,list,footer); root.append(section);
    const warm = recent && Date.now() - recent.time < 30000;
    let alive = true, busy = false, rows = warm ? recent.rows : [];
    let rendered = null, initialRead;
    const valid = () => alive && section.isConnected && allowed();
    function close() {
      if (!alive) return;
      alive = false;
      document.removeEventListener('pointerdown',outside,true);
      document.removeEventListener('keydown',escape,true);
      global.removeEventListener('soduwork-data-scope-changed',close);
      section.remove(); onClose();
    }
    function outside(event) {
      if (!section.contains(event.target) && !event.target.closest?.('.mobile-action-header')) close();
    }
    function escape(event) { if (event.key === 'Escape') {event.preventDefault(); close();} }
    closeButton.onclick = close;
    document.addEventListener('pointerdown',outside,true);
    document.addEventListener('keydown',escape,true);
    global.addEventListener('soduwork-data-scope-changed',close);
    const paths = {
      item:'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M3 10h18',
      create:'M12 4v16 M4 12h16', clear:'M5 12h14',
      manage:'M4 7h16 M4 12h16 M4 17h16', retry:'M20 4v6h-6 M19 10a7 7 0 1 0 0 6',
    };
    function action(slot,title,callback,selected = false) {
      const item = node('button','mobile-catalog-row');
      item.type = 'button'; item.dataset.catalogSlot = slot;
      if (selected) item.setAttribute('aria-pressed','true');
      const ns = 'http://www.w3.org/2000/svg';
      const icon = document.createElementNS(ns,'svg'), path = document.createElementNS(ns,'path');
      icon.setAttribute('viewBox','0 0 24 24'); icon.setAttribute('aria-hidden','true');
      path.setAttribute('d',paths[slot]); icon.append(path);
      const copy = node('span','mobile-catalog-copy');
      copy.append(node('strong','',title)); item.append(icon,copy);
      if (selected) {
        const check = node('span','mobile-catalog-check','✓');
        check.setAttribute('aria-hidden','true'); item.append(check);
      }
      item.onclick = async () => {
        if (!valid()) return;
        if (busy) await initialRead;
        if (valid() && !busy && item.isConnected) await callback();
      };
      return item;
    }
    function message(text) {
      const item = node('p','mobile-catalog-message',text);
      item.dataset.catalogMessage = ''; item.setAttribute('role','status');
      return item;
    }
    function wait(value) {
      busy = value;
      section.setAttribute('aria-busy',String(value));

    }
    function failure(error) {
      recent = null; rendered = null; rows = [];
      list.replaceChildren(message(error.message || words('无法读取项目','Could not read projects')),
        action('retry',words('重新加载','Retry'),load));
    }
    function render() {
      const query = search.value.trim().toLocaleLowerCase();
      search.hidden = !query && rows.length < 7;
      const visible = rows.filter(row => row.title.toLocaleLowerCase().includes(query));
      const signature = JSON.stringify([visible.map(row => [row.id,row.title]),current?.id,query]);
      if (signature === rendered) return;
      rendered = signature;
      list.replaceChildren(...visible.map(row =>
        action('item',row.title,() => select(row.id),current?.id === row.id)));
      if (!visible.length) list.append(message(query ? words('没有匹配的项目','No matching projects') : words('暂无项目','No projects yet')));
      if (current) list.append(action('clear',words('不使用项目','Use no project'),() => select('')));
    }
    async function load() {
      wait(true);
      if (rows.length || warm && recent) render();
      else list.replaceChildren(message(words('正在加载…','Loading…')));
      const version = ++revision;
      try {
        const reply = await bridge('list');
        if (!valid()) return;
        // A draft may finish hydrating while its picker is opening. Keep its
        // newer choice and still paint the requested list.
        rows = version === revision ? applyList(reply) : reply.items;
        if (!Array.isArray(rows)) throw Error(words('项目列表暂不可用','Projects unavailable'));
        render();
      }
      catch (error) {if (valid()) failure(error);}
      finally {if (valid()) wait(false);}
    }
    async function select(id) {
      wait(true); const version = ++revision;
      try {
        const reply = await bridge('select',{id});
        if (allowed() && version === revision) update(reply.selected);
        close();
      } catch (error) {if (valid()) failure(error);}
      finally {if (valid()) wait(false);}
    }
    const reopenError = error => {if (allowed()) global.petSay?.(error.message);};
    async function create() {
      const version = ++revision;
      recent = null; close();
      try {
        const reply = await bridge('name');
        if (!allowed() || version !== revision || !reply?.name) return;
        const value = await bridge('create',{name:reply.name});
        if (allowed() && version === revision) update(value.selected);
      } catch (error) {reopenError(error);}
    }
    async function manage() {
      recent = null; close();
      try {await global.SoduWorkMobileDrafts?.flush?.(); await bridge('manage'); if (allowed()) await refresh();}
      catch (error) {reopenError(error);}
    }
    footer.append(action('create',words('新建项目','Create project'),create),
      action('manage',words('管理项目','Manage projects'),manage));
    search.oninput = render;
    initialRead = load();
    return {close,valid,group};
  }
  global.SoduWorkComposerProjects = {
    mount, initialize, selected:() => current, draft:() => established ? null : current,
    restore(value) {if (!established && value) {++revision; update(value);}},
    async created(taskId, id) {
      established = true; ++revision;
      const result = await global.SoduWorkMobileBridge.call('created',{taskId,...(id ? {sidebarProjectId:id} : {})});
      if (result?.projectWarning) {update(null); global.petSay?.(result.projectWarning);}
    },
  };
})(window);
