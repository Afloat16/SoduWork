(function (global) {
  'use strict';
  const roots = new WeakMap();
  let generation = 0;
  const groups = {
    requirement:['需求','Requirements'], automation:['自动化','Automation'],
    project:['选择项目','Select project'], plugin:['插件','Plugins'], goal:['目标','Goal'], capability:['能力','Capabilities'],
  };
  const media = [
    ['camera','相机','Camera'], ['photo','相册','Photos'], ['file','文件','Files'],
  ];
  function words(pair) { return pair[global.SoduWorkI18n?.getLocale?.() === 'en-US' ? 1 : 0]; }

  // A catalog identity keeps its tint across searches, selection and restored drafts.
  const glyphs = {
    project:'M3 8V6a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8h18',
    plugin:'M4 7h5a3 3 0 1 1 6 0h4v5a3 3 0 1 1 0 6v2H4v-6a3 3 0 1 0 0-6z',
    document:'M6 3h8l4 4v14H6z M14 3v5h4 M9 12h6m-6 4h4',
    chart:'M4 4v16h16 M8 16v-5m5 5V7m5 9v-7',
    code:'m8 8-4 4 4 4m8-8 4 4-4 4m-3-11-2 14',
    design:'m5 15 9-10 4 4L9 19l-5 1z M12 7l5 5',
    globe:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M3 12h18 M12 3q-7 9 0 18 7-9 0-18',
    flow:'M3 4h7v6H3z M14 14h7v6h-7z M7 10v7h7',
  };
  function appearance(group, id, title) {
    const name = String(title || '') + ' ' + String(id || '');
    const known = [[/代码|开发|编程|code|developer|script/i,'code'],
      [/表格|分析|数据|chart|sheet|excel/i,'chart'], [/文档|写作|word|pdf|document/i,'document'],
      [/设计|绘图|图像|design|image|paint/i,'design'], [/搜索|地图|翻译|web|search|map/i,'globe'],
      [/流程|自动化|workflow|automation/i,'flow']];
    const glyph = group === 'project' ? 'project' : known.find(([test]) => test.test(name))?.[1] || group;
    let hash = 0;
    for (const char of String(id || title || group)) hash = (Math.imul(hash,31) + char.codePointAt(0)) >>> 0;
    return {glyph, tone:group === 'project' ? 0 : hash % 6};
  }
  function decorate(svg, group, id, title) {
    if (!svg || !['plugin','project'].includes(group)) return;
    const {glyph,tone} = appearance(group,id,title);
    svg.classList.add('mobile-capability-art');
    svg.dataset.tone = tone;
    svg.querySelector('path')?.setAttribute('d',glyphs[glyph] || glyphs.plugin);
  }
  global.SoduWorkComposerArt = {appearance,decorate,paths:glyphs};

  function forRoot(root) {
    if (roots.has(root)) return roots.get(root);
    const find = selector => root.querySelector(selector);
    const activeSession = () => global.NativeChat?.sessionInfo?.() || {};
    const scope = () => {
      const session = activeSession();
      const targets = global.SoduWorkMobileSession;
      const target = (session.ref && targets?.executionTarget?.(session.ref)) || targets?.draftTarget?.() || {};
      return JSON.stringify([session.ref || '', session.sessionId || '', session.draftId || '',target.runnerKind || '',target.runnerId || '']);
    };
    let identity, prefix, catalog;
    const chipKeys = new WeakMap();
    let chipSerial = 0, fileMenuScope = '', pendingInput;
    function setFileMenu(open) {
      const next = open ? currentPrefix() : '';
      if (fileMenuScope === next) return;
      fileMenuScope = next;
      global.dispatchEvent(new Event('soduwork:attachment-sources'));
    }
    function selections() {
      const plugins = global.SoduWorkMobileComposerActions?.chosenPlugins?.() || [];
      let pluginIndex = 0;
      return Array.from(root.querySelectorAll('.nplugin-chip')).filter(chip =>
        !chip.parentElement?.hidden && chip.querySelector('button')).map(chip => {
        const mode = chip.dataset.kind === 'action';
        const remove = chip.querySelector('button');
        const label = chip.querySelector(':scope > b,:scope > span')?.textContent.trim() || '';
        const group = mode ? (/自动化|automation/i.test(label) ? 'automation' : 'requirement') : 'plugin';
        const id = (group === 'plugin' ? plugins[pluginIndex++]?.pluginId : '') || label;
        if (!chipKeys.has(chip)) chipKeys.set(chip,++chipSerial);
        const key = 'picked-' + chipKeys.get(chip);
        const editable = chip.getAttribute('role') === 'button';
        return {chip, target:editable ? chip : remove, row:{id:currentPrefix() + key,group:key,groupLabel:label,
          label,slot:'picked',icon:group,selected:true,identity:id,...appearance(group,id,label),
          hint:editable ? chip.title : remove.getAttribute('aria-label'),editable}};
      }).filter(item => item.row.label);
    }
    const directSources = {goal:'#nchatMoreGoal',capability:'#nchatAbility'};
    const close = () => catalog?.close();
    function available() {
      const input = find('#nchatInput'), more = find('#nchatMore');
      return root.isConnected && input && !input.disabled && more && !more.hidden &&
        !global.SoduWorkMobilePersonalConversation && !find('#nchatSend[data-mobile-send-blocked]');
    }
    function currentPrefix() {
      const next = scope();
      if (next !== identity) { identity = next; prefix = 'quick-' + (++generation) + '-'; }
      return prefix;
    }
    function rows(files) {
      const base = currentPrefix();
      const canWork = available();
      const personal = root.isConnected && global.SoduWorkMobilePersonalConversation;
      if (!canWork && (!personal || files)) return [];
      const result = [], more = find('#nchatMore');
      function add(group, slot, labels, selector) {
        const source = find(selector);
        if (!source || source.hidden) return;
        result.push({group, groupLabel: groups[group] ? words(labels) : '',
          slot, label:words(labels), icon:files ? slot : group,
          id:base + group + '-' + slot,
          disabled:more.disabled || source.disabled || source.getAttribute('aria-disabled') === 'true'});
      }
      if (files) {
        const choices = fileMenuScope === base
          ? [['library','资料库','Library'],['upload','上传本地文件','Upload local files']]
          : media;
        for (const [slot, zh, en] of choices) add('attachments',slot,[zh,en],'#nchatFilePick');
      } else {
        const projects = global.SoduWorkComposerProjects;
        if (projects) {
          const selected = projects.selected();
          const label = selected?.title || words(groups.project);
          result.push({group:'project',slot:'list',icon:'project',id:base+'project-list',
            label,groupLabel:label,selected:Boolean(selected),disabled:false});
        }
        if (!canWork) return result;
        const chosen = selections().map(item => item.row);
        const groupLabel = (group,moreLabel) => chosen.some(row => row.icon === group) ? moreLabel : groups[group];
        result.push(...chosen.filter(row => row.icon === 'plugin'));
        add('plugin','list',groupLabel('plugin',['更多插件','More plugins']),'#nchatPlugins');
        result.push(...chosen.filter(row => row.icon === 'requirement' || row.icon === 'automation'));
        add('requirement','list',groups.requirement,'[data-mobile-handoff="requirement"]');
        add('automation','list',groups.automation,'[data-mobile-handoff="automation"]');
        for (const [group, selector] of Object.entries(directSources)) {
          const node = find(selector);
          if (node && !node.disabled && node.getAttribute('aria-disabled') !== 'true' && global.getComputedStyle(node).display !== 'none') {
            add(group,'direct',groups[group],selector);
          }
        }
      }
      return result;
    }
    function pickMedia(slot, valid, placement) {
      const source = {camera:'camera',photo:'gallery',upload:'files'}[slot];
      if (!placement && global.SoduWorkNativeComposer?.active?.()) {
        return global.SoduWorkNativeComposer.pickFiles(source,valid);
      }
      // Present the actual input at the source tile, in the document that received the gesture.
      const doc = placement?.doc || document;
      const picker = doc.createElement('input');
      picker.type = 'file';
      const ua = doc.defaultView.navigator;
      const ios = /iPad|iPhone|iPod/.test(ua.userAgent) ||
        (ua.platform === 'MacIntel' && ua.maxTouchPoints > 1);
      if (slot !== 'upload') picker.accept = 'image/*';
      else if (ios) picker.accept = 'application/octet-stream';
      if (slot === 'camera') picker.setAttribute('capture','environment');
      else picker.multiple = true;
      const rect = placement?.rect;
      Object.assign(picker.style,{position:'fixed',opacity:'0',pointerEvents:'none',
        left:(rect?.left || 0)+'px',top:(rect?.top || 0)+'px',
        width:Math.max(1,rect?.width || 1)+'px',height:Math.max(1,rect?.height || 1)+'px'});
      picker.tabIndex = -1;
      picker.setAttribute('aria-hidden','true');
      pendingInput?.remove();
      pendingInput = picker;
      const cleanup = () => {picker.remove();if (pendingInput === picker) pendingInput = null;};
      picker.oncancel = cleanup;
      picker.onchange = () => {
        try {
          if (pendingInput === picker && valid() && picker.files?.length) {
            const batch = Array.from(picker.files);
            if (batch.length > 20 || batch.some(file => !file.size) ||
                batch.reduce((sum,file) => sum + file.size,0) > 90 * 1024 * 1024) {
              global.petSay?.(words(['最多添加20个文件，文件不能为空，合计不能超过90MB。','Select up to 20 nonempty files, 90 MB total.']));
              return;
            }
            global.SoduWorkNativeComposer.attachPickedFiles(root,picker.files);
          }
        } finally {cleanup();}
      };
      doc.body.append(picker);
      try {picker.click();} catch (error) {cleanup();throw error;}
    }
    let library;
    function chooseLibrary() {
      library ??= global.SoduWorkMobileLibrary.mount(root,{
        headless:true,state:() => ({ref:scope()}),available,
        say:message => global.petSay?.(message)
      });
      library.button?.click();
    }
    function recentPhotos() {
      if (fileMenuScope === currentPrefix() || !rows(true).some(item => item.slot === 'photo' && !item.disabled)) return [];
      const base = currentPrefix() + 'photo-';
      return global.SoduWorkRecentPhotos.list().map(({id,label,thumbnail}) => ({
        group:'recent',slot:'photo',id:base+id,label,thumbnail,
      }));
    }
    async function activate(id, placement) {
      if (id?.startsWith(currentPrefix() + 'photo-')) {
        const allowed = () => recentPhotos().some(row => row.id === id);
        if (!allowed()) throw Error(words(['图片已变化，请重新选择','Photo changed. Select it again.']));
        const original = await global.SoduWorkRecentPhotos.file(id.slice((currentPrefix() + 'photo-').length));
        if (!original || !allowed()) throw Error(words(['请从相册重新选择图片','Please select the photo again']));
        const files = global.SoduWorkNativeComposer.acceptedFiles(root);
        if (files.length >= 20 || files.reduce((sum,f) => sum + f.size,original.size) > 90 * 1024 * 1024) {
          throw Error(words(['附件最多20个，合计不超过90MB','Up to 20 attachments and 90 MB per message']));
        }
        const input = find('#nchatFile'), transfer = new DataTransfer();
        transfer.items.add(original);
        input.files = transfer.files;
        input.dispatchEvent(new Event('change',{bubbles:true}));
        return;
      }
      const candidate = () => [...rows(false),...rows(true)].find(item => item.id === id && !item.disabled);
      const item = candidate();
      if (!item) throw Error(words(['操作已变化，请重新选择','This action changed. Please select it again.']));
      const valid = () => Boolean(candidate());
      close();
      if (item.slot === 'picked') {
        const choice = selections().find(entry => entry.row.id === id);
        if (choice) choice.target.click();
        return;
      }
      if (item.group === 'attachments') {
        if (item.slot === 'file') return setFileMenu(true);
        if (item.slot === 'library') return chooseLibrary();
        return pickMedia(item.slot,valid,placement);
      }
      if (item.slot === 'direct') return find(directSources[item.group]).click();
      catalog = global.SoduWorkComposerCatalog.mount(root,item.group,valid,() => { catalog = null; },currentPrefix());
    }
    const actions = {selections, list:() => {
      if (catalog && !catalog.valid()) close();
      return rows(false);
    },attachments:() => rows(true),recentPhotos,activate,close,resetAttachments:() => setFileMenu(false)};
    global.addEventListener('pagehide',() => {pendingInput?.remove();library?.destroy();close();},{once:true});
    roots.set(root,actions);
    return actions;
  }
  // A synchronous call from the same-origin Flutter host preserves Safari's user activation.
  global.soduWorkPickComposerAttachment = function(id,left,top,width,height) {
    const root = document.querySelector('.nbox.work-composer');
    if (!root || !global.SoduWorkNativeComposer?.active?.() || !global.frameElement?.isConnected) return false;
    const actions = forRoot(root);
    if (!actions.attachments().some(row => row.id === id && !row.disabled)) return false;
    void actions.activate(id,{doc:global.frameElement.ownerDocument,rect:{left,top,width,height}})
      .catch(error => global.petSay?.(error.message));
    return true;
  };
  global.SoduWorkComposerQuickActions = {forRoot};
})(window);
