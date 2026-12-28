/* Personal connections and the product catalog share one page and one search. */
(function(global) {
  'use strict';
  let cleanup = null;
  const platform = () => global.SoduWorkPlatformDirectory;
  const entries = () => platform()?.entries?.() || [];
  const guided = () => global.SoduWorkCreation?.enabled('connector') === true;
  const tags = () => global.SoduWorkConnectorTags;
  const managed = item => tags()?.isManaged?.(item.templateKey);
  function openManaged(ctx, item, reconnectId) {
    if (!guided() || ctx.isCurrent?.() === false) return;
    ctx.closeModal?.();
    return global.SoduWorkCreation.open('connector', { templateKey: item.key || item.templateKey,
      assetId: reconnectId, brief: reconnectId ? tSegment('重新授权当前连接') :
        tSegment('连接企业服务') + '「' + (item.label || item.name) + '」' });
  }
  const display = item => tags()?.format(item?.tags) || '';
  const text = (tag, cls, value) => { const el=document.createElement(tag); el.className=cls||''; if(value!==undefined)el.textContent=value; return el; };
  function button(label, handler, cls='btn-mini') { const el=text('button',cls,label);el.type='button';el.onclick=handler;return el; }
  function mark(value) {
    const el=text('span','cap-card-icon cap-plugin-brand cap-ability-icon icon-mcp');const file=global.SoduWorkConnectorBrand?.asset(value);
    if(file){const img=document.createElement('img');img.src='assets/connector-brands/'+file;img.alt='';img.className='cap-connector-product-icon';img.width=28;img.height=28;img.draggable=false;el.append(img);}
    else {el.textContent=String(value.name||value.label||'C').slice(0,1).toUpperCase();el.setAttribute('aria-hidden','true');}
    return el;
  }
  const short = value => global.SoduWorkConnectorConfig?.summary(value) || String(value||'').split('。')[0];
  function productName(item, templates) {
    if (managed(item)) return '';
    if (item.storage === 'hub') return tSegment('历史 Hub 连接');
    const label = item.label || item.templateName || templates.get(item.templateKey);
    if (label) return label;
    // An installed account can outlive its catalog entry, for example while the Hub is offline.
    const key = global.SoduWorkConnectorBrand?.identify?.(item);
    if (!key) return '';
    const names = {postgres:'PostgreSQL',mysql:'MySQL',sqlite:'SQLite',github:'GitHub',gitlab:'GitLab',mongodb:'MongoDB',clickhouse:'ClickHouse'};
    return names[key] || key.split('-').map(word => word.charAt(0).toUpperCase()+word.slice(1)).join(' ');
  }
  // Translate card metadata fragments before joining them; whole-node phrase lookup cannot match composite labels.
  const tSegment = value => {
    const i18n = global.SoduWorkI18n;
    const text = String(value ?? '');
    return i18n && typeof i18n.translateText === 'function' ? i18n.translateText(text) : text;
  };
  function models(mcp) {
    const native=entries().filter(x=>x.added);
    const nativeFeishu=native.filter(x=>x.key==='feishu');
    return [
      ...native.map(item=>{
        const extra = item.connectionId && item.connectionId !== 'default';
        const multiple = native.some(other => other !== item && other.key === item.key);
        const suffix = multiple && (item.account || (extra ? item.connectionId.slice(0, 8) : tSegment('默认账号')));
        return {kind:'native',key:'native:'+item.key+(extra?':'+item.connectionId:''),item,
          name:item.account||suffix||item.label,description:item.description,source:'本机'};
      }),
      ...(mcp.personal||[]).filter(x=>!nativeFeishu.some(owner=>platform()?.ownsRegistration?.(owner,x) ?? String(x.id).startsWith('soduwork-feishu-'))).map(item=>{
        const binding = (mcp.managedBindings || []).find(entry => entry.id === item.templateKey);
        const source = managed(item) && item.storage === 'local' ? tSegment('本机') : managed(item) ? [tSegment('企业提供'), binding?.environment,
          binding?.actor === 'service' && tSegment('团队账号')].filter(Boolean).join(' · ') :
          item.storage === 'hub' ? tSegment('历史 Hub 连接') : item.builtIn ? '系统提供 · 本机' : '本机';
        return {kind:'personal',key:'personal:'+item.id,item,name:item.displayName||item.name,description:item.description,source};
      }),
      ...(mcp.company||[]).filter(x=>(mcp.enabledCompany||[]).includes(x.name)).map(item=>({kind:'company',key:'company:'+item.id,item,name:item.displayName||item.name,description:item.description,source:'企业提供'+(item.type==='http'?'':' · 本机')})),
    ];
  }
  function status(model) {
    const x=model.item;
    if(model.kind==='native')return {label:({connected:'已连接',disconnected:'已断开',needs_auth:'需要授权',needs_setup:'待连接',preparing:'准备中',connecting:'连接中',awaiting_user:'等待确认',error:'需检查',offline:'电脑离线',unknown:'待检查'})[x.state]||'待检查',tone:x.connected?'ok':['needs_auth','error'].includes(x.state)?'attention':'quiet'};
    if(model.kind==='personal'&&!x.enabled)return{label:'已停用',tone:'quiet'};
    const value=x.connectionState||x.health?.connectionState;
    return {label:({verified:'已验证',needs_auth:'需重新授权',offline:'电脑离线',error:'需检查',configured:'已配置'})[value]||(model.kind==='company'?'已添加':'已配置'),tone:value==='verified'?'ok':['needs_auth','error','offline'].includes(value)?'attention':'quiet'};
  }
  const filters = {all:'全部', connected:'已连接', configured:'已配置', attention:'需处理', disabled:'已停用'};
  function group(model, state) {
    if (state.tone === 'ok') return 'connected';
    if (model.kind === 'personal' && !model.item.enabled) return 'disabled';
    if (model.kind === 'native' || state.tone === 'attention') return 'attention';
    return 'configured';
  }
  function checked(item) {
    const value = item.checkedAt || item.health?.checkedAt;
    if (!value) return '';
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return '';
    return date.toLocaleString(global.SoduWorkI18n?.getLocale?.() || undefined,
      {year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit'});
  }
  function tagChip(tag) {
    const chip = text('span','connector-tag',tags().format([tag]));
    chip.dataset.userContent = '';
    return chip;
  }
  function managePersonal(ctx,item,template) {
    if (managed(item) && guided() && item.enabled) return openManaged(ctx, item, item.id);
    if(!managed(item)&&!item.builtIn&&item.canEdit!==false)return ctx.openMcpEditor(item,template,{allowAdditional:true});
    const layer=ctx.openModal(item.name,'此连接由系统维护','<p class="connector-readonly-copy">'+ctx.h(short(item.description)||'此连接可供本机任务按需使用。')+'</p><p data-readonly-state role="status"></p>',
      '<button class="btn-mini" data-readonly-toggle></button>');
    const action=layer.querySelector('[data-readonly-toggle]'),note=layer.querySelector('[data-readonly-state]');
    const update=()=>{const latest=(ctx.getMcp().personal||[]).find(x=>x.id===item.id);action.textContent=latest?.enabled?'停用连接':'启用连接';};update();
    action.onclick=async()=>{if(action.disabled||ctx.isCurrent?.()===false)return;action.disabled=true;if(!ctx.state().pending&&!ctx.state().error)ctx.toggle('personal',item.id);const ok=await ctx.retry();
      if(layer.hidden||layer.querySelector('[data-readonly-toggle]')!==action||ctx.isCurrent?.()===false)return;
      action.disabled=false;update();if(!ok)action.textContent='重试保存';note.textContent=ok?'已保存':'保存未完成，可以重试。';};
  }
  function findModel(ctx,key){return models(ctx.getMcp()).find(x=>x.key===key);}
  function editTags(ctx, model) {
    const original = tags().safe(model.item.tags);
    const layer = ctx.openModal('编辑标签', '',
      '<div data-tag-account></div><div data-tag-checked hidden><span>上次检查</span><time></time></div>' +
      '<label class="cap-field"><span>标签</span>' +
      '<input class="cap-input" data-connection-tags maxlength="512" autocomplete="off" aria-describedby="capTagHint"></label>' +
      '<p id="capTagHint">请用逗号分隔多个标签，最多 10 个，每个最多 24 字。请勿填写敏感信息。</p><p role="status" data-tags-error></p>' +
      '<section data-tag-usage hidden><b>在对话中使用</b><div data-tags-preview data-user-content></div></section>',
      '<button class="btn-mini" data-tags-clear>清空标签</button><button class="btn-mini primary" data-tags-save>保存标签</button>');
    layer.classList.add('cap-hub-drawer');
    const copy = text('div','connector-row-copy');
    const name = text('b','connector-row-name',model.name);
    name.dataset.userContent = '';
    const service = productName(model.item,new Map((ctx.data?.mcpTemplates || []).map(x => [x.key,x.name])));
    copy.append(name,text('span','connector-row-description',service && service!==model.name ? service : model.source));
    const state = status(model);
    layer.querySelector('[data-tag-account]').append(mark(model.item),copy,text('span','connector-state '+state.tone,state.label));
    const date = checked(model.item);
    if (date) {
      layer.querySelector('[data-tag-checked]').hidden = false;
      layer.querySelector('[data-tag-checked] time').textContent = date;
    }
    const input = layer.querySelector('[data-connection-tags]'), save = layer.querySelector('[data-tags-save]');
    const reset = layer.querySelector('[data-tags-clear]'), error = layer.querySelector('[data-tags-error]');
    const live = () => ctx.isCurrent?.() !== false && layer.isConnected && !layer.hidden &&
      layer.querySelector('[data-tags-save]') === save;
    input.value = original.join(', ');
    input.oninput = () => {
      const preview = layer.querySelector('[data-tags-preview]');
      try {
        const values = tags().parse(input.value);
        layer.querySelector('[data-tag-usage]').hidden = !values.length;
        preview.replaceChildren(...values.map(tag => {
          const chip = tagChip(tag);
          const remove = button('×', () => {
            if (!live() || input.disabled) return;
            input.value = values.filter(value => value !== tag).join(', ');
            input.oninput(); input.focus();
          }, 'connector-tag-remove');
          remove.setAttribute('aria-label', tSegment('移除')+' '+tag);
          chip.append(remove);
          return chip;
        }));
        save.disabled = false; error.textContent = '';
      } catch {
        layer.querySelector('[data-tag-usage]').hidden = true;
        preview.textContent = ''; save.disabled = true;
        error.textContent = tSegment('标签无效，请检查格式和长度。');
      }
    };
    input.oninput();
    reset.onclick = () => { input.value = ''; input.oninput(); input.focus(); };
    input.onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) save.click(); };
    save.onclick = async () => {
      if (!live() || save.disabled) return;
      save.disabled = input.disabled = reset.disabled = true;
      try {
        const values = tags().parse(input.value);
        const current = findModel(ctx, model.key);
        if (!current || JSON.stringify(tags().safe(current.item.tags)) !== JSON.stringify(original)) throw Error();
        const item = current.item;
        if (current.kind === 'native') {
          if (model.item.draftToken !== item.draftToken) throw Error();
          const result = await global.soduWorkAPI.platformConnections.update(item.key,
            {connectionId:item.connectionId, tags:values, originalTags:original,
              ...(item.draftToken && {draftToken:item.draftToken})});
          if (!result?.ok || result.provider !== item.key || result.connectionId !== item.connectionId) throw Error();
          if (!ctx.isCurrent()) return;
          platform().applyTags(item.key, result);
          if (item.key === 'feishu' && result.registrationId && result.registrationId === item.registrationId) {
            ctx.onTagsSaved('personal', result.registrationId, tags().safe(result.tags));
          }
        } else {
          const result = await ctx.editorContext().api.updateConnectorTags(item.id, values, original, current.kind === 'company');
          const saved = result?.[current.kind]?.find(row => row.id === item.id);
          if (!result?.ok || !saved) throw Error();
          if (ctx.isCurrent()) ctx.onTagsSaved(current.kind, item.id, tags().safe(saved.tags), saved.localRevision);
        }
        if (live()) ctx.closeModal();
      } catch {
        if (!live()) return;
        error.textContent = tSegment('标签未保存，请刷新连接列表后重试。');
        save.disabled = input.disabled = reset.disabled = false;
      }
    };
    input.focus();
  }
  function editName(ctx, model) {
    const original = String(model.item.name || '').trim();
    const layer = ctx.openModal('编辑连接名称', '',
      '<label class="cap-field"><span>连接名称</span><input class="cap-input" data-connection-name maxlength="60" autocomplete="off"></label>' +
      '<p role="status" data-name-error></p>',
      '<button class="btn-mini" data-name-cancel>取消</button><button class="btn-mini primary" data-name-save>保存名称</button>');
    layer.classList.add('cap-hub-drawer');
    const input = layer.querySelector('[data-connection-name]');
    const save = layer.querySelector('[data-name-save]');
    const cancel = layer.querySelector('[data-name-cancel]');
    const error = layer.querySelector('[data-name-error]');
    input.value = original;
    const live = () => ctx.isCurrent?.() !== false && !layer.hidden && layer.querySelector('[data-connection-name]') === input;
    cancel.onclick = () => ctx.closeModal();
    save.onclick = async () => {
      if (!live() || save.disabled) return;
      const name = input.value.trim();
      if (!name || name.length > 60) { error.textContent = '连接名称不能为空，且最多 60 个字符。'; return; }
      const current = findModel(ctx, model.key);
      if (!current || current.kind !== 'personal' || current.item.name !== original) {
        error.textContent = '连接列表已变化，请刷新后重试。'; return;
      }
      save.disabled = input.disabled = true;
      try {
        const result = await ctx.editorContext().api.renameMyMcpServer(current.item.id, name, original);
        const saved = result?.personal?.find(row => row.id === current.item.id);
        if (!result?.ok || !saved || saved.name !== name) throw Error();
        if (ctx.isCurrent()) ctx.onNameSaved(current.item.id, saved.name, saved.localRevision);
        if (live()) ctx.closeModal();
      } catch {
        if (live()) { error.textContent = '名称未保存，请刷新连接列表后重试。'; save.disabled = input.disabled = false; }
      }
    };
    input.focus(); input.select();
  }
  function menu(label='更多操作') {
    const el=text('details','connector-row-menu');const summary=text('summary');summary.setAttribute('aria-label',label);summary.append(global.SoduWorkMcpManagement.moreIcon());
    const body=text('div','connector-menu-body');el.append(summary,body);
    el.addEventListener('toggle',()=>{if(el.open){const bounds=el.getBoundingClientRect(),frame=el.closest('.cap-content')?.getBoundingClientRect();el.classList.toggle('drop-up',bounds.bottom+body.offsetHeight+8>Math.min(innerHeight,frame?.bottom||innerHeight));}if(el.open)el.closest('.cap-connections-view')?.querySelectorAll('details[open]').forEach(x=>{if(x!==el)x.open=false;});});
    el.addEventListener('keydown',e=>{if(e.key==='Escape'&&el.open){e.stopPropagation();el.open=false;summary.focus();}});
    return{el,body};
  }
  function nativeContext(ctx){return{openModal:ctx.openModal,closeModal:ctx.closeModal,onChanged:ctx.onPlatformChanged,onConnectionChanged:ctx.onPlatformConnectionChanged,isCurrent:ctx.isCurrent,
    async manageConflict(id,active) {
      if (!active()) return;
      await ctx.onPlatformConnectionChanged?.();
      if (!active()) return;
      const row = ctx.getMcp().personal?.find(item => item.id === id && String(item.name).toLowerCase() === 'feishu');
      if (!row || row.builtIn || row.canEdit === false) throw Error('连接列表已变化，请刷新后再管理同名连接');
      return ctx.openMcpEditor(row,null,{editName:true});
    }};}
  function makeRow(model,ctx,actions) {
    const row=text('article','connector-connection-row');row.dataset.connectionKey=model.key;
    const latest=()=>ctx.isCurrent?.()===false?null:findModel(ctx,model.key);
    const manage=button('',()=>{const now=latest();if(!now)return;
      if(now.kind==='native')platform().open(now.item.key,nativeContext(ctx),now.item);
      else if(now.kind==='company')actions.company(now.item);
      else managePersonal(ctx,now.item,null);
    },'connector-manage');manage.dataset.connectionManage=model.key;manage.setAttribute('aria-label','管理'+model.name);
    const copy=text('span','connector-row-copy');
    const name=text('b','connector-row-name',model.name);
    if(model.item.account || model.kind==='personal'&&!model.item.builtIn)name.dataset.userContent='';
    copy.append(name,text('span','connector-row-description'));
    manage.append(mark(model.item),copy);
    const editable = tags() && (model.kind!=='native' || global.soduWorkAPI?.platformConnections?.update);
    const edit = () => { const current = latest(); if (current) editTags(ctx,current); };
    const tagList = editable ? button('',edit,'connector-row-tags') : text('div','connector-row-tags');
    row.append(manage,tagList,text('span','connector-state'),text('time','connector-checked'));
    const ops=text('div','connector-row-actions');row.append(ops);
    {
      const quick = button('', () => {
        const now = latest();
        if (!now) return;
        if (now.kind === 'personal' && !now.item.enabled) ctx.toggle('personal',now.item.id);
        else manage.click();
      }, 'connector-quick');
      ops.append(quick);
      const more=menu(model.name+'的更多操作');ops.append(more.el);
      const action=(label,fn)=>{const b=button(label,()=>{more.el.open=false;const now=latest();if(now)fn(now);},'');more.body.append(b);return b;};
      const native = model.kind === 'native';
      const personal = model.kind === 'personal' && !model.item.builtIn && model.item.canEdit !== false;
      if(editable) action('编辑标签', now=>editTags(ctx,now)).dataset.editConnectionTags=model.key;
      if(personal) action('编辑名称', now=>editName(ctx,now)).dataset.editConnectionName=model.key;
      const system = model.kind === 'personal' && tags()?.isSystem(model.item.templateKey);
      if(guided() && (managed(model.item) || personal || system || native && global.soduWorkAPI?.platformConnections?.create))
        action(system ? '新增连接' : '连接其他账号', now=>{
          if(native) return ctx.createConnection(null,now.item);
          if(managed(now.item)) return openManaged(ctx,now.item);
          const template=ctx.data?.mcpTemplates?.find(x=>x.key===now.item.templateKey);
          if(!template && (now.item.type==='http'||now.item.apiDefinition) &&
             !Object.keys(now.item.keycloak||{}).length && !String(now.item.url||'').includes('?'))
            return global.SoduWorkCreation.open('connector',{assetId:now.item.id,brief:tSegment('为当前连接添加另一个账号')});
          return ctx.createConnection(template);
        }).dataset.addConnection=model.key;
      if(native){
        if(model.key==='native:wecom' && global.SoduWorkIMRemote && ctx.editorContext().api.im)
          action('机器人聊天设置',()=>document.querySelector('.im-remote-open')?.click()).dataset.wecomChatSettings='';
        const discard = action('放弃未完成的连接',async now=>{
          if (!now.item.draft || now.item.removalToken || !now.item.draftToken || now.item.draftToken !== model.item.draftToken) return;
          const result=await global.soduWorkAPI.platformConnections.discard(now.item.key,
            {connectionId:now.item.connectionId,draftToken:now.item.draftToken});
          if(ctx.isCurrent?.()!==false && result?.ok) await platform().load({force:true});
        });
        discard.dataset.discardConnection = model.key;
        discard.classList.add('danger');
        if (global.soduWorkAPI?.platformConnections?.uninstall) {
          const remove = action('卸载连接器', now => {
            if (now.item.removalToken)
              ctx.capabilityEditors().openUninstallPlatform(now.item, ctx.isCurrent);
          });
          remove.dataset.uninstallConnection = model.key;
          remove.classList.add('danger');
        }
      }else if(model.kind==='personal'){
        const toggle=action(model.item.enabled?'停用':'启用',now=>ctx.toggle('personal',now.item.id));toggle.dataset.toggleMcp=model.item.id;
        if(guided()&&managed(model.item)&&model.item.enabled)action('重新授权',now=>openManaged(ctx,now.item,now.item.id));
        if(guided()&&!managed(model.item)&&model.item.canEdit&&!model.item.builtIn)action('用对话改进',now=>{
          if(!now.item.canEdit||now.item.builtIn||!guided())return;
          // Offer a new candidate without forwarding the existing endpoint, environment, or credentials.
          const template=ctx.data?.mcpTemplates?.find(x=>x.key===now.item.templateKey);
          const brief=global.SoduWorkI18n?.t?.('为「{name}」制作改进版，保留原连接。',null,{name:now.name})||'为「'+now.name+'」制作改进版，保留原连接。';
          global.SoduWorkCreation.open('connector',{operation:'improve',assetId:now.item.id,brief,templateKey:template?.key});
        });
        if(!managed(model.item))action('导出配置',now=>global.SoduWorkConnectorExport?.open(ctx.editorContext(),{ids:[now.item.id]}));
        if(model.item.canDelete === true)action('卸载连接器',now=>ctx.capabilityEditors().openDeleteMcp(now.item,ctx.isCurrent)).classList.add('danger');
      }else action('移出我的连接器',now=>ctx.toggle('company',now.item.name));
      if(!more.body.children.length)more.el.remove();
    }
    return row;
  }
  function reconcile(root,ctx,actions,view) {
    const list = root.querySelector('[data-my-connections]');
    if (!list) return;
    const needle = String(ctx.query || '').trim().toLowerCase();
    const templates = new Map((ctx.data?.mcpTemplates || []).map(x => [x.key, x.name]));
    const all = models(ctx.getMcp());
    const matches = [];
    for (const model of all) {
      const {item} = model;
      model.service = productName(item,templates) || model.source;
      if (![model.name,item.name,model.service,model.description,item.templateKey,item.key,model.source,display(item)]
        .some(value => String(value || '').toLowerCase().includes(needle))) continue;
      model.status = status(model);
      model.group = group(model,model.status);
      model.checked = checked(item);
      matches.push(model);
    }
    for (const filter of root.querySelectorAll('[data-connection-group]')) {
      const id = filter.dataset.connectionGroup;
      const n = id === 'all' ? matches.length : matches.filter(m => m.group===id).length;
      filter.hidden = !n && id!=='all' && id!==view.filter;
      filter.setAttribute('aria-pressed', String(id===view.filter));
      filter.querySelector('span').textContent = String(n);
    }
    const shown = matches.filter(m => view.filter==='all' || m.group===view.filter);
    if (view.order==='name') shown.sort((a,b) => a.name.localeCompare(b.name));
    if (view.order==='state') shown.sort((a,b) => a.status.label.localeCompare(b.status.label));
    const keep = new Set(shown.map(x => x.key));
    const rows = new Map([...list.children].map(row => [row.dataset.connectionKey,row]));
    for (const [key,row] of rows) {
      if (keep.has(key)) continue;
      if (row.contains(document.activeElement)) {
        const next = [...rows.values()].find(x => keep.has(x.dataset.connectionKey));
        (next?.querySelector('.connector-manage') || document.getElementById('capAddButton'))?.focus({preventScroll:true});
      }
      row.remove();
    }
    shown.forEach((model,index) => {
      const row = rows.get(model.key) || makeRow(model,ctx,actions);
      const {item,status:state} = model;
      if (list.children[index] !== row) list.insertBefore(row,list.children[index] || null);
      const badge = row.querySelector('.connector-state');
      badge.textContent = state.label;
      badge.className = 'connector-state '+state.tone;
      row.querySelector('.connector-row-name').textContent = model.name;
      row.querySelector('.connector-row-menu summary')?.setAttribute('aria-label', model.name+'的更多操作');
      row.querySelector('.connector-row-description').textContent = model.service === model.name ? model.source : model.service;
      const labels = tags()?.safe(item.tags) || [];
      const chips = row.querySelector('.connector-row-tags');
      if (chips.tagName==='BUTTON') {
        chips.title = tSegment('编辑标签');
        chips.setAttribute('aria-label',[chips.title,model.name,display(item)].filter(Boolean).join(' '));
      }
      chips.replaceChildren(...labels.map(tagChip));
      if (!labels.length) chips.textContent = '—';
      const time = row.querySelector('time');
      time.textContent = model.checked || '—';
      const toggle = row.querySelector('[data-toggle-mcp]');
      if (toggle) toggle.textContent = item.enabled ? '停用' : '启用';
      const discard = row.querySelector('[data-discard-connection]');
      if (discard) discard.hidden = !item.draft || !item.draftToken || !!item.removalToken;
      const uninstall = row.querySelector('[data-uninstall-connection]');
      if (uninstall) {
        uninstall.hidden = !item.removalToken;
        uninstall.disabled = ['preparing','connecting','awaiting_user'].includes(item.state);
      }
      const manage = row.querySelector('.connector-manage');
      manage.title = [model.name,short(model.description),display(item)].filter(Boolean).join(' · ');
      manage.setAttribute('aria-label',tSegment(model.kind==='native'&&!item.connected?'重新连接':'管理')+' '+model.name);
      const quick = row.querySelector('.connector-quick');
      const needsAuth = (item.connectionState || item.health?.connectionState || item.state) === 'needs_auth';
      quick.textContent = model.group==='disabled' ? '启用' :
        needsAuth && (managed(item) || model.kind==='native' || model.kind==='personal' && !item.builtIn && item.canEdit!==false) ? '重新授权' :
        model.kind==='native' && item.state==='disconnected' ? '重新连接' : '';
      quick.hidden = !quick.textContent;
    });
    root.querySelector('.connector-table-head').hidden = !shown.length;
    list.parentElement.classList.toggle('has-check-time',shown.some(model => model.checked));
    const empty = root.querySelector('[data-connections-empty]');
    empty.hidden = !!shown.length;
    const filtered = view.filter!=='all';
    const canClear = Boolean(needle || filtered);
    empty.querySelector('b').textContent = canClear ? '没有找到匹配的连接' : '连接工作中使用的工具';
    empty.querySelector('p').textContent = needle ? '可以换个关键词，或添加新的连接。' : filtered ? '' : '添加后，可在对话、插件和自动化中使用。';
    empty.querySelector('button').textContent = '清除筛选';
    empty.querySelector('button').hidden = !canClear;
    root.querySelector('[data-my-connection-count]').textContent = String(all.length);
  }
  function render(content,ctx) {
    const view = content._connectorContext?.isCurrent?.() ? content._connectorView : null;
    cleanup?.(view);
    content._connectorContext = ctx;
    content._connectorView = view || {filter:'all',order:'default',expanded:false};
    const directory = content._connectorView;
    content.innerHTML =
      '<div class="cap-connections-view"><section class="connector-mine" aria-labelledby="myConnectorsHeading">'+
        '<div hidden><b id="myConnectorsHeading">我的连接器</b><span data-my-connection-count></span></div>'+
        '<header class="cap-hub-tools"><div class="cap-hub-filters"></div><div data-connection-tools>'+
          '<select data-connection-order aria-label="默认排序"><option value="default">默认排序</option><option value="name">按名称排序</option><option value="state">按状态排序</option></select>'+
          '<button class="connector-refresh" title="刷新" aria-label="刷新">'+ctx.ICON.refresh+'</button>'+
        '</div></header>'+
        '<div class="cap-connector-save" role="status" hidden><span></span><button class="btn-mini" data-connector-retry>重试保存</button></div>'+
        (ctx.data && !ctx.data.summary?.mcpReady?'<p class="connector-access-note">公司尚未开放连接执行能力；已保存的配置会为你保留。</p>':'')+
        '<div class="connector-table-head"><span>连接</span><span>标签</span><span>状态</span><span class="connector-checked">上次检查</span></div>'+
        '<div class="connector-connections" data-my-connections></div><div class="connector-empty sw-empty-state sw-empty-state--compact" data-connections-empty><span class="connector-empty-icon sw-empty-state-icon">' + ctx.ICON.connections + '</span><b class="sw-empty-state-title"></b><p class="sw-empty-state-description"></p><button class="btn-mini sw-empty-state-action" data-connection-empty-add hidden>清除筛选</button></div></section>'+
      '<section class="connector-common-section" aria-labelledby="commonConnectorsHeading"><header class="connector-section-heading">'+
        '<b id="commonConnectorsHeading" tabindex="-1">常用连接器</b><span data-connector-results hidden></span>'+
        '<button class="connector-link" data-library-expand></button></header>'+
        '<div class="connector-library-grid" data-connector-library></div><p class="connector-library-empty" data-library-empty hidden>没有找到匹配的产品，试试其他名称，或使用连接地址添加。</p></section></div>';
    content.querySelector('[data-connector-retry]').onclick=ctx.retry;
    content.querySelector('[data-connection-empty-add]').onclick=()=>{
      if (directory.filter!=='all' || ctx.query) {
        directory.filter='all';
        ctx.clearSearch();
      } else if (guided()) ctx.createConnection();
      else openLibrary(ctx);
    };
    const actions = global.SoduWorkMcpManagement.enhance(content,{...ctx.editorContext(),compactConnections:true});
    const bar = content.querySelector('.cap-mcp-manage-bar');
    content.querySelector('[data-connection-tools]').append(bar);
    bar.querySelector('[data-mcp-import]').dataset.connectorImport = '';
    const custom = button('使用连接地址',() => {
      if (ctx.isCurrent()) guided()?ctx.createConnection():ctx.openMcpEditor(null,null);
    });
    custom.dataset.connectorCustom = '';
    bar.querySelector('.connector-menu-body').prepend(custom);
    content._connectorActions = actions;
    content._connectorUpdate = () => reconcile(content,ctx,actions,directory);
    for (const [id,label] of Object.entries(filters)) {
      const filter = button('',() => { directory.filter = id; content._connectorUpdate(); },'');
      filter.dataset.connectionGroup = id;
      filter.append(text('b','',label),text('span'));
      content.querySelector('.cap-hub-filters').append(filter);
    }
    const order = content.querySelector('[data-connection-order]');
    order.value = directory.order;
    order.onchange = () => { directory.order = order.value; content._connectorUpdate(); };
    const refresh = content.querySelector('.connector-refresh');
    refresh.onclick = async () => {
      if (!ctx.isCurrent() || refresh.disabled) return;
      refresh.disabled = true;
      try {
        await platform()?.load?.({force:true});
        if (ctx.isCurrent() && content._connectorContext===ctx) await ctx.refresh?.();
      } finally { refresh.disabled = false; }
    };
    mountLibrary(content,ctx);
    sync(content,ctx.getMcp(),ctx.state());
    const off=platform()?.subscribe?.(()=>{if(!content.isConnected||!content.querySelector('[data-my-connections]'))return;content._connectorUpdate();content._connectorLibrarySync?.();ctx.onPlatformChanged?.();});
    const menuEvents=new AbortController();
    document.addEventListener('pointerdown',event=>{content.querySelectorAll('details[open]').forEach(el=>{if(!el.contains(event.target))el.open=false;});},{signal:menuEvents.signal});
    content.addEventListener('focusout',event=>{
      // activeElement can briefly be body before the destination receives focus.
      const next=event.relatedTarget;
      queueMicrotask(()=>{content.querySelectorAll('details[open]').forEach(el=>{if(!el.contains(next||document.activeElement))el.open=false;});});
    },{signal:menuEvents.signal});
    // Repainting search results or receiving a late catalog must not close an open phone dialog.
    directory.disposeIM ||= global.SoduWorkIMRemote?.mount(content,ctx);
    cleanup=next=>{
      if (next!==directory) directory.disposeIM?.();
      menuEvents.abort();off?.();delete content._connectorContext;delete content._connectorView;
      delete content._connectorUpdate;delete content._connectorActions;delete content._connectorLibrarySync;
    };
    platform()?.load?.().catch(()=>{});
  }
  function dispose(){cleanup?.();cleanup=null;}
  function sync(root,mcp,state={}) {
    if(!root?._connectorContext)return;
    root._connectorUpdate?.();const el=root.querySelector('.cap-connector-save');
    if(el){el.hidden=!state.pending&&!state.error;el.querySelector('span').textContent=state.error?'选择尚未保存：'+state.error:'正在保存…';el.querySelector('button').hidden=!state.error;}
    root._connectorLibrarySync?.();
  }
  function openLibrary(ctx) {
    if(ctx.isCurrent?.()===false)return;
    // A tag can match only the accounts. Make all services reachable from Add in that case.
    const search=document.getElementById('capSearch');
    if (search?.value && !document.querySelector('[data-connector-library] .connector-library-card:not([hidden])')) {
      search.value='';
      search.dispatchEvent(new Event('input',{bubbles:true}));
    }
    const heading=document.getElementById('commonConnectorsHeading');
    if(!heading)return;
    const expand = heading.parentElement.querySelector('[data-library-expand]');
    if(expand&&!expand.hidden&&expand.getAttribute('aria-expanded')!=='true')expand.click();
    heading.scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
    heading.focus({preventScroll:true});
  }
  function openPlatform(key,ctx,item,onConnected) {
    if(ctx.isCurrent?.()===false||!entries().some(x=>x.key===key))return;
    return platform().open(key,{...nativeContext(ctx),onConnected},item);
  }
  function selectPlatform(key,ctx) {
    const provider=entries().find(x=>x.key===key);
    if(!provider||ctx.isCurrent?.()===false)return;
    const existing = entries().filter(item => item.key === key && item.added);
    if(existing.length && guided() && global.soduWorkAPI?.platformConnections?.create) {
      const chooser=ctx.openModal(provider.label,'选择要管理的连接','<div data-connector-accounts></div>',
        '<button class="btn-mini" data-connector-another>连接其他账号</button>');
      chooser.querySelector('.cap-modal').classList.add('cap-connector-library');
      for(const item of existing){
        const account = item.account || (item.connectionId === 'default' ? tSegment('默认账号') : item.connectionId.slice(0,8));
        chooser.querySelector('[data-connector-accounts]').append(button([account,display(item)].filter(Boolean).join(' · '),
          ()=>openPlatform(key,ctx,item),'connector-account-choice'));
      }
      chooser.querySelector('[data-connector-another]').onclick=()=>ctx.createConnection(null,provider);
      return;
    }
    if(!provider.added&&provider.auth!=='qr'&&guided())return ctx.createConnection(null,provider);
    return openPlatform(key,ctx);
  }
  const selected=(ctx,key)=>(ctx.getMcp()?.personal||[]).filter(x=>x.templateKey===key);
  function manageTemplate(item,ctx,fromDirectory=false) {
    if(ctx.isCurrent?.()===false)return;
    const rows=selected(ctx,item.key);
    if(tags()?.isManaged?.(item.key) && !rows.length)return openManaged(ctx,item);
    if(!rows.length)return fromDirectory&&guided()?ctx.createConnection(item):ctx.openMcpEditor(null,item);
    if(rows.length===1&&fromDirectory)return managePersonal(ctx,rows[0],item);
    const chooser=ctx.openModal(item.name,'选择要管理的连接','<div data-connector-accounts></div>','<button class="btn-mini" data-connector-another>连接其他账号</button>');
    chooser.querySelector('.cap-modal').classList.add('cap-connector-library');
    for(const row of rows)chooser.querySelector('[data-connector-accounts]').append(button([row.displayName||row.name,display(row)].filter(Boolean).join(' · '),()=>managePersonal(ctx,row,item),'connector-account-choice'));
    // The guide has already collected intent. Do not send "another account" back to the guide.
    chooser.querySelector('[data-connector-another]').onclick=()=>tags()?.isManaged?.(item.key)?openManaged(ctx,item):
      fromDirectory&&guided()?ctx.createConnection(item):ctx.openMcpEditor(null,item);
  }
  function mountLibrary(content,ctx) {
    const editor=ctx.editorContext(),api=editor.api,owner=api.taskStorageKey?.('ops');
    const holder=content.querySelector('[data-connector-library]');
    const expand=content.querySelector('[data-library-expand]');
    const view=content._connectorView;
    expand.onclick=()=>{view.expanded=!view.expanded;refresh();};
    const current=()=>content.isConnected&&content._connectorContext===ctx&&content.querySelector('[data-connector-library]')===holder&&api.taskStorageKey?.('ops')===owner;
    const cards=[];
    function addCard(kind,item){
      const card=button('',async()=>{
        if(!current()||card.disabled)return;
        if(kind==='native')return selectPlatform(item.key,ctx);
        if(kind==='template')return manageTemplate(item,ctx,true);
        const live=(ctx.getMcp().company||[]).find(x=>x.id===item.id);if(!live)return;
        if(ctx.state().pending||ctx.state().error){card.disabled=true;const ok=await ctx.retry();if(current()){card.disabled=false;refresh();if(!ok)label.textContent='重试保存';}return;}
        if((ctx.getMcp().enabledCompany||[]).includes(live.name))return contentActions().company(live);
        if(card.disabled)return;card.disabled=true;ctx.toggle('company',live.name);
        const ok=await ctx.retry();if(!current())return;
        card.disabled=false;if(ok)refresh();else label.textContent='保存未完成 · 重试';
      },'connector-library-card');
      if(kind==='template')card.dataset.template=item.key;
      if(kind==='native')card.dataset.platformConnect=item.key;
      if(kind==='company')card.dataset.companyConnect=item.id;
      const name=item.label||item.name,copy=text('span','cap-template-copy'),label=text('em','connector-library-action');
      copy.append(text('b','',name),text('span','connector-library-description',short(item.description)||'接入你的工作工具'),label);
      card.append(mark(item),copy);holder.append(card);
      cards.push({kind,item,card,label,search:[name,item.key,item.description,item.category].join(' ').toLowerCase()});
    }
    function contentActions(){return content?._connectorActions||global.SoduWorkMcpManagement.enhance(document.createElement('div'),{...ctx.editorContext(),compactConnections:true});}
    entries().filter(item=>!item.connectionId||item.connectionId==='default').forEach(item=>addCard('native',item));
    if (guided()) for (const item of ctx.getMcp().managedBindings || []) {
      if (tags()?.isManaged?.(item.id)) addCard('template', { key: item.id, name: item.label,
        category: tSegment('企业提供'), risk: 'read',
        description: [item.environment, tSegment(item.actor === 'service' ? '团队账号' : '个人')].filter(Boolean).join(' · ') });
    }
    (ctx.getMcp().company||[]).forEach(item=>addCard('company',item));
    [...(ctx.data?.mcpTemplates||[])].sort((a,b)=>Number(String(b.key||'').startsWith('connector-'))-Number(String(a.key||'').startsWith('connector-'))).forEach(item=>addCard('template',item));
    function refresh(){
      if(!current())return;let count=0;const needle=String(ctx.query||'').trim().toLowerCase();
      const limit=7;
      const expanded=!!needle||view.expanded;
      holder.classList.toggle('compact',!expanded);
      expand.hidden=!!needle||cards.length<=limit;
      expand.setAttribute('aria-expanded',String(expanded));
      expand.textContent=expanded?'收起':'查看全部';
      cards.forEach((x,index)=>{
        const match=!needle||x.search.includes(needle);
        x.card.hidden=!match||!expanded&&index>=limit;if(match)count++;
        let added=false;
        if(x.kind==='native')added=entries().some(e=>e.key===x.item.key && e.added);
        else if(x.kind==='template')added=selected(ctx,x.item.key).length>0;
        else added=(ctx.getMcp().enabledCompany||[]).includes(x.item.name);
        x.card.classList.toggle('is-added',added);x.label.textContent=x.kind==='company'&&ctx.state().error?'重试保存':added?'已添加 · 管理':x.kind==='company'?'企业提供 · 待添加':x.kind==='native'?'账号授权 · 待连接':[x.item.category,x.item.risk==='read'?'只读':x.item.risk==='network'?'网络访问':'可能写入','待配置'].filter(Boolean).map(part => tSegment(part)).join(' · ');
        x.card.title = [x.item.label||x.item.name,short(x.item.description),x.label.textContent].filter(Boolean).join(' · ');
      });
      content.querySelector('[data-connector-results]').textContent=String(count);content.querySelector('[data-library-empty]').hidden=!!count;
      content.querySelector('.connector-common-section').hidden=!count&&!!content.querySelector('[data-connection-key]');
    }
    content._connectorLibrarySync=refresh;refresh();
  }
  global.SoduWorkConnectorDirectory={render,sync,dispose,openLibrary,openPlatform,manageTemplate,count:mcp=>models(mcp).length};
})(window);
